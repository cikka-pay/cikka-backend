import { Router, Request, Response } from "express";
import { rewardsRulesStore } from "../services/rewardsRulesStore.service";
import { prisma } from "../config/prisma";
import { RewardsCalcService } from "../services/rewardsCalc.service";
import { config } from "../config/env";

const router = Router();

// Test-only endpoints: they create fake orders / return hard-coded numbers, so they do not exist in production.
const devOnly = (_req: Request, res: Response, next: () => void) => {
  if (config.isProduction) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  next();
};

router.get("/rules", (_req: Request, res: Response) => {
  res.json({ rules: rewardsRulesStore.getAll() });
});

router.put("/rules/:id", (req: Request, res: Response) => {
  const updated = rewardsRulesStore.updateRule(String(req.params.id), req.body || {});
  if (!updated) {
    res.status(404).json({ error: "Reward rule not found" });
    return;
  }
  res.json({ rule: updated });
});

router.post("/rules", (req: Request, res: Response) => {
  const body = req.body || {};
  if (!body.channel || !body.slabCode || !body.label) {
    res.status(400).json({ error: "channel, slabCode, and label are required" });
    return;
  }
  const created = rewardsRulesStore.createRule({
    channel: body.channel,
    slabCode: String(body.slabCode),
    label: String(body.label),
    minAmount: Number(body.minAmount) || 0,
    maxAmount: body.maxAmount === null || body.maxAmount === "" ? null : Number(body.maxAmount),
    cashbackMin: Number(body.cashbackMin) || 0,
    cashbackMax: Number(body.cashbackMax) || 0,
    ciPointsMin: Number(body.ciPointsMin) || 0,
    ciPointsMax: Number(body.ciPointsMax) || 0,
    multiplier: Number(body.multiplier) || 1,
    tier: body.tier || "STANDARD",
    isActive: body.isActive !== false,
  });
  res.status(201).json({ rule: created });
});

router.delete("/rules/:id", (req: Request, res: Response) => {
  const deleted = rewardsRulesStore.deleteRule(String(req.params.id));
  if (!deleted) {
    res.status(404).json({ error: "Reward rule not found" });
    return;
  }
  res.json({ deleted: true });
});

router.post("/simulate", (req: Request, res: Response) => {
  const orderAmount = Math.max(0, Number(req.body?.orderAmount) || 0);
  const isSpecialSeller = Boolean(req.body?.isSpecialSeller);
  const result = RewardsCalcService.calculateMallPurchaseRewards(orderAmount, isSpecialSeller);
  res.json({ simulation: result });
});

router.get("/analytics", devOnly, (_req: Request, res: Response) => {
  res.json({
    analytics: {
      totalRewardsRupees: 23902,
      totalRewardsChange: 4.2,
      mallCashbackRupees: 16815,
      mallCashbackChange: 1.7,
      payCashbackRupees: 7087,
      payCashbackChange: -2.9,
      ciPointsIssued: 143412,
      ciPointsChange: 0.9,
      budgetUtilizationPercent: 65,
      monthlySeries: [
        { label: "Jan", value: 7400 },
        { label: "Feb", value: 6200 },
        { label: "Mar", value: 9200, highlight: true },
        { label: "Apr", value: 5800 },
        { label: "May", value: 8600 },
        { label: "Jun", value: 4100 },
      ],
    },
  });
});

router.get("/mall-orders", async (_req: Request, res: Response) => {
  try {
    const orders = await prisma.order.findMany({
      orderBy: { createdAt: "desc" },
      take: 100,
      include: {
        user: { select: { id: true, name: true, phone: true, email: true } },
        seller: { select: { isSpecialSeller: true } },
        items: {
          include: {
            product: { select: { id: true, name: true } },
          },
        },
      },
    });

    const formatted = orders.map((o) => {
      const totalAmount = Number(o.totalAmount) || 0;
      const itemsSum = o.items.reduce(
        (sum, it) => sum + (Number(it.unitPrice) || 0) * (it.quantity || 1),
        0
      );
      // Product raw price (excluding ₹11.79 buyer platform fee) — matches MallOrderPlacedScreen
      const rawProductPrice =
        itemsSum > 0 && itemsSum < totalAmount
          ? itemsSum
          : totalAmount > 11.79
          ? Math.round((totalAmount - 11.79) * 100) / 100
          : totalAmount;
      const reward = RewardsCalcService.calculateMallPurchaseRewards(
        rawProductPrice,
        Boolean(o.seller?.isSpecialSeller)
      );
      return {
        id: o.id,
        orderNumber: o.orderNumber,
        customerName: o.customerName || o.user?.name || "Unknown",
        customerPhone: o.customerPhone || o.user?.phone || "—",
        customerEmail: o.customerEmail || o.user?.email || "—",
        shippingAddress: o.shippingAddress || "—",
        customerCity: o.customerCity || "—",
        pincode: o.pincode || "—",
        status: o.status,
        totalAmount,
        rawProductPrice,
        cashbackEarned: reward.cashbackEarned,
        ciPointsEarned: reward.ciPointsEarned,
        rewardStatus: o.status === "DELIVERED" ? "CREDITED" : "PENDING_DELIVERY_WINDOW",
        createdAt: o.createdAt,
        items: o.items.map((it) => ({
          id: it.id,
          title: it.product?.name || "Product",
          quantity: it.quantity,
          unitPrice: Number(it.unitPrice) || 0,
        })),
      };
    });

    res.json({ orders: formatted });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch Cikka Mall orders" });
  }
});

router.post("/bypass-mall-order", devOnly, async (req: Request, res: Response) => {
  try {
    const {
      customerName = "Test Customer",
      customerPhone = "9999999999",
      customerEmail = "test@cikka.in",
      shippingAddress = "Bypass Test Address",
      customerCity = "Mumbai",
      pincode = "400001",
      totalAmount = 0,
      items = [],
      isSpecialSeller = false,
    } = req.body || {};

    const firstSeller =
      (isSpecialSeller
        ? await prisma.seller.findFirst({ where: { isSpecialSeller: true }, select: { id: true } })
        : null) || (await prisma.seller.findFirst({ select: { id: true } }));
    const firstProduct = await prisma.product.findFirst({ select: { id: true, price: true } });
    if (!firstSeller || !firstProduct) {
      res.status(400).json({ error: "No seller/product found in DB to attach order" });
      return;
    }

    const order = await prisma.order.create({
      data: {
        sellerId: firstSeller.id,
        orderNumber: `CIKKA-BYPASS-${Date.now()}`,
        customerName,
        customerPhone,
        customerEmail,
        shippingAddress,
        customerCity,
        pincode,
        status: "PENDING",
        totalAmount: Number(totalAmount) || Number(firstProduct.price) || 100,
        items: {
          create: (Array.isArray(items) && items.length > 0
            ? items
            : [{ productId: firstProduct.id, quantity: 1, unitPrice: Number(totalAmount) || Number(firstProduct.price) || 100 }]
          ).map((it: any) => ({
            productId: it.productId || firstProduct.id,
            quantity: Number(it.quantity) || 1,
            unitPrice: Number(it.unitPrice) || Number(firstProduct.price) || 100,
          })),
        },
      },
    });

    res.json({ order });
  } catch (err) {
    res.status(500).json({ error: "Failed to create bypass mall order" });
  }
});

export default router;
