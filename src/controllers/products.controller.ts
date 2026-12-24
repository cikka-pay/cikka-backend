import { Request, Response } from "express";
import { DEV_PLACEHOLDER_PHONE } from "../utils/buyerPhone";
import { assertCartPurchasable, sendCheckoutError } from "../services/checkoutGuard.service";
import { config } from "../config/env";
import { prisma } from "../config/prisma";
import { Prisma } from "../generated/prisma/client";
import { walletService } from "../services/wallet.service";
import { computeMallCashbackDiscount } from "../services/mallCashback.service";
import { DEFAULT_SETTLEMENT_CONFIG, round2 } from "../services/settlementCalculator.service";
import { shipwayService } from "../services/shipway.service";
import { asyncHandler } from "../utils/asyncHandler";
import { needsReReview, pickSellerProductFields } from "../services/productListing.service";

const LIVE_STATUSES = ["ACTIVE", "INACTIVE", "OUT_OF_STOCK"];

/** Only verified, non-suspended sellers can list SKUs. */
async function assertSellerCanList(sellerId: string): Promise<string | null> {
  const s = await prisma.seller.findUnique({
    where: { id: sellerId },
    select: { onboardingStatus: true, isSuspended: true },
  });
  if (!s) return "Seller not found";
  if (s.isSuspended) return "Your seller account is suspended. You can't add or update products.";
  if (s.onboardingStatus !== "VERIFIED") return "Complete KYB verification before adding products.";
  return null;
}

async function getValidSellerId(req: Request): Promise<string> {
  const rawSellerId = req.seller?.id;
  const reqSellerId = typeof rawSellerId === "object" && rawSellerId !== null
    ? ((rawSellerId as any).id || String(rawSellerId))
    : (typeof rawSellerId === "string" ? rawSellerId : undefined);

  if (reqSellerId) {
    const existingSeller = await prisma.seller.findUnique({ where: { id: reqSellerId } });
    if (existingSeller) return existingSeller.id;
  }

  if (req.admin?.id) {
    if (req.body?.sellerId) return req.body.sellerId;
    const firstSeller = await prisma.seller.findFirst();
    if (firstSeller) return firstSeller.id;
  }

  // Allow test seller creation only in development
  if (!config.isProduction) {
    const firstSeller = await prisma.seller.findFirst();
    if (firstSeller) return firstSeller.id;

    const newSeller = await prisma.seller.create({
      data: {
        phone: `+91${DEV_PLACEHOLDER_PHONE}`,
        businessName: "Aura Vogue Store",
        phoneVerified: true,
        onboardingStatus: "VERIFIED",
      },
    });
    return newSeller.id;
  }

  throw new Error("Seller authentication required");
}

export const listProducts = asyncHandler(async (req: Request, res: Response) => {
  const { page = "1", limit = "500", status, category, q, sellerId } = req.query as any;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 500));
  const skip = (pageNum - 1) * limitNum;

  const where: Prisma.ProductWhereInput = {};

  // Case 1: Admin Panel
  if (req.admin?.id) {
    if (status) where.status = status;
    if (sellerId) where.sellerId = sellerId;
  }
  // Case 2: Authenticated Seller (via Seller Dashboard cikka-fe)
  else if (req.seller?.id) {
    where.sellerId = req.seller.id;
    if (status) where.status = status;
  }
  // Case 3: Public Customer / Mobile App Mall (No Seller JWT attached)
  else {
    // Condition: ONLY admin-approved active products from active sellers displayed in Cikka Mall
    where.status = "ACTIVE";
    where.seller = { isSuspended: false };
    if (sellerId) where.sellerId = sellerId;
  }

  if (category && category.toLowerCase() !== "all") {
    where.category = { equals: category, mode: "insensitive" };
  }

  if (q) {
    where.OR = [
      { name: { contains: q, mode: "insensitive" } },
      { sku: { contains: q, mode: "insensitive" } },
      { brandName: { contains: q, mode: "insensitive" } },
      { description: { contains: q, mode: "insensitive" } },
    ];
  }

  const [data, total] = await Promise.all([
    prisma.product.findMany({
      where,
      skip,
      take: limitNum,
      orderBy: { createdAt: "desc" },
      include: {
        variants: true,
        seller: {
          select: {
            id: true,
            businessName: true,
            onboardingStatus: true,
            isSpecialSeller: true,
            onboarding: {
              select: {
                businessCategory: true,
              },
            },
          },
        },
      },
    }),
    prisma.product.count({ where }),
  ]);

  const stats = await reviewStatsFor(data.map((p) => p.id));
  res.json({
    data: data.map((p) => ({ ...p, ratingAvg: stats.get(p.id)?.ratingAvg ?? null, reviewCount: stats.get(p.id)?.reviewCount ?? 0 })),
    meta: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum),
    },
  });
});

/** Real review aggregates (ratingAvg is null when a product has no reviews). */
async function reviewStatsFor(productIds: string[]): Promise<Map<string, { ratingAvg: number | null; reviewCount: number }>> {
  const out = new Map<string, { ratingAvg: number | null; reviewCount: number }>();
  if (productIds.length === 0) return out;
  const rows = await prisma.productReview.groupBy({
    by: ["productId"],
    where: { productId: { in: productIds } },
    _avg: { rating: true },
    _count: { _all: true },
  });
  for (const r of rows) {
    out.set(r.productId, { ratingAvg: r._avg.rating == null ? null : Math.round(r._avg.rating * 10) / 10, reviewCount: r._count._all });
  }
  return out;
}

export const getProduct = asyncHandler(async (req: Request, res: Response) => {
  const where: Prisma.ProductWhereInput = { id: req.params.id };
  if (!req.admin?.id) {
    if (req.seller?.id) where.sellerId = req.seller.id;
    else {
      where.status = "ACTIVE";
      where.seller = { isSuspended: false };
    }
  }
  const product = await prisma.product.findFirst({
    where,
    include: {
      variants: true,
      seller: {
        select: {
          id: true,
          businessName: true,
          onboardingStatus: true,
          isSpecialSeller: true,
          onboarding: {
            select: {
              businessCategory: true,
            },
          },
        },
      },
    },
  });
  if (!product) {
    res.status(404).json({ error: "Product not found" });
    return;
  }
  const stats = (await reviewStatsFor([product.id])).get(product.id);
  res.json({ ...product, ratingAvg: stats?.ratingAvg ?? null, reviewCount: stats?.reviewCount ?? 0 });
});

export const createProduct = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = await getValidSellerId(req);
  const data = req.body || {};

  if (!req.admin?.id) {
    const blocked = await assertSellerCanList(sellerId);
    if (blocked) {
      res.status(403).json({ error: blocked });
      return;
    }
  }

  // variants and legacy single imageUrl are handled safely
  const { variants, imageUrl } = data;
  let productData: Record<string, any>;
  try {
    productData = pickSellerProductFields(data);
  } catch (e: any) {
    res.status(400).json({ error: e?.message || "Invalid product details" });
    return;
  }
  if (productData.weightGrams === undefined) {
    res.status(400).json({ error: "Enter the product's actual weight in grams" });
    return;
  }
  if (!productData.returnPolicy) {
    res.status(400).json({ error: "Choose a return / exchange policy" });
    return;
  }
  // A seller either keeps a draft or submits for review. Only admin approval makes a SKU live.
  const initialStatus = data.status === "DRAFT" ? "DRAFT" : "PENDING_APPROVAL";

  let finalImageUrls = productData.imageUrls;
  if (!finalImageUrls && imageUrl) {
    finalImageUrls = [imageUrl];
  } else if (Array.isArray(finalImageUrls) && imageUrl && !finalImageUrls.includes(imageUrl)) {
    finalImageUrls = [imageUrl, ...finalImageUrls];
  }

  if (productData.mrp !== undefined && productData.price !== undefined && productData.price > productData.mrp) {
    res.status(400).json({ error: "Selling price cannot exceed MRP" });
    return;
  }

  const seller = await prisma.seller.findUnique({
    where: { id: sellerId },
    include: { onboarding: true },
  });
  const onboardedBrand = seller?.businessName || seller?.onboarding?.businessName;
  const finalBrandName = onboardedBrand || productData.brandName || undefined;

  const product = await prisma.product.create({
    data: {
      sellerId,
      ...productData,
      imageUrls: finalImageUrls,
      brandName: finalBrandName,
      status: initialStatus,
      variants: variants && variants.length > 0 ? {
        create: variants.map((v: any) => ({
          typeName: v.typeName,
          value: v.value,
          stockQty: v.stockQty ?? 0,
          price: v.price,
        })),
      } : undefined,
    } as Prisma.ProductUncheckedCreateInput,
    include: { variants: true },
  });

  res.status(201).json(product);
});

export const updateProduct = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const data = req.body;

  const isSeller = Boolean(req.seller?.id);
  const isAdmin = Boolean(req.admin?.id);

  if (!isSeller && !isAdmin) {
    res.status(401).json({ error: "Seller or admin authentication required" });
    return;
  }

  const whereClause: Prisma.ProductWhereInput = { id };
  if (isSeller && !isAdmin) {
    whereClause.sellerId = req.seller!.id;
  }

  const existing = await prisma.product.findFirst({ where: whereClause, include: { variants: true } });
  if (!existing) {
    res.status(404).json({ error: "Product not found or not owned by seller" });
    return;
  }

  const { variants, imageUrl } = data;
  let updateData: Record<string, any>;
  if (isAdmin) {
    // Admin edits go through as before (status changes use the approval endpoint).
    const { variants: _v, imageUrl: _i, status: _s, sellerId: _sid, id: _id, ...rest } = data;
    updateData = rest;
  } else {
    const blocked = await assertSellerCanList(existing.sellerId);
    if (blocked) {
      res.status(403).json({ error: blocked });
      return;
    }
    try {
      updateData = pickSellerProductFields(data);
    } catch (e: any) {
      res.status(400).json({ error: e?.message || "Invalid product details" });
      return;
    }
  }

  if (imageUrl) {
    if (!updateData.imageUrls) {
      updateData.imageUrls = [imageUrl];
    } else if (Array.isArray(updateData.imageUrls) && !updateData.imageUrls.includes(imageUrl)) {
      updateData.imageUrls = [imageUrl, ...updateData.imageUrls];
    }
  }

  const effectiveMrp = updateData.mrp !== undefined ? updateData.mrp : (existing.mrp !== null ? Number(existing.mrp) : undefined);
  const effectivePrice = updateData.price !== undefined ? updateData.price : Number(existing.price);
  if (effectiveMrp !== undefined && effectivePrice > effectiveMrp) {
    res.status(400).json({ error: "Selling price cannot exceed MRP" });
    return;
  }

  // Ensure brand name cannot be altered away from seller onboarded brand
  const seller = await prisma.seller.findUnique({
    where: { id: existing.sellerId },
    include: { onboarding: true },
  });
  const onboardedBrand = seller?.businessName || seller?.onboarding?.businessName;
  if (onboardedBrand) {
    updateData.brandName = onboardedBrand;
  }

  // Detect pricing or MRP update by seller
  const requestedNewPrice = updateData.price !== undefined ? Number(updateData.price) : undefined;
  const requestedNewMrp = updateData.mrp !== undefined ? Number(updateData.mrp) : undefined;
  const priceChanged = requestedNewPrice !== undefined && Math.abs(requestedNewPrice - Number(existing.price)) > 0.001;
  const mrpChanged = requestedNewMrp !== undefined && (existing.mrp === null || Math.abs(requestedNewMrp - Number(existing.mrp)) > 0.001);

  if (!req.admin?.id) {
    if (existing.pendingPrice !== null && (priceChanged || mrpChanged)) {
      res.status(400).json({ error: "A price update request is already pending approval by Admin" });
      return;
    }

    if (existing.status === "ACTIVE" || existing.status === "INACTIVE" || existing.status === "OUT_OF_STOCK") {
      if (priceChanged || mrpChanged) {
        // Record requested new price for Admin Seller Dashboard approval
        updateData.pendingPrice = requestedNewPrice !== undefined ? requestedNewPrice : Number(existing.price);
        if (requestedNewMrp !== undefined) {
          updateData.pendingMrp = requestedNewMrp;
        }
        updateData.priceRequestedAt = new Date();

        // Keep product running with its current/last price and status
        updateData.price = existing.price;
        if (existing.mrp !== null) {
          updateData.mrp = existing.mrp;
        } else {
          delete updateData.mrp;
        }
        updateData.status = existing.status;
      }
    }

    // Status a seller can ask for. Nothing a seller sends ever makes a SKU live by itself.
    const requested = String(data.status || "");
    const isLive = LIVE_STATUSES.includes(existing.status);
    if (isLive) {
      const variantsChanged =
        Array.isArray(variants) &&
        JSON.stringify(variants.map((v: any) => [v.typeName, v.value]).sort()) !==
          JSON.stringify(((existing as any).variants || []).map((v: any) => [v.typeName, v.value]).sort());
      if (needsReReview(existing as any, updateData) || variantsChanged) {
        // Material change to a live SKU → off the Mall until admin re-approves it.
        updateData.status = "PENDING_APPROVAL";
        updateData.rejectionReason = null;
      } else if (requested === "INACTIVE" && existing.status === "ACTIVE") {
        updateData.status = "INACTIVE"; // seller pauses the listing
      } else if (requested === "ACTIVE" && existing.status === "INACTIVE") {
        updateData.status = "ACTIVE"; // resume an already-approved listing
      } else {
        updateData.status = existing.status;
      }
    } else if (requested === "DRAFT") {
      updateData.status = existing.status === "PENDING_APPROVAL" ? "PENDING_APPROVAL" : "DRAFT";
    } else {
      // DRAFT / REJECTED / PENDING → (re)submitted for review
      updateData.status = "PENDING_APPROVAL";
      updateData.rejectionReason = null;
    }
  }

  if (variants && Array.isArray(variants)) {
    await prisma.productVariant.deleteMany({ where: { productId: id } });
    if (variants.length > 0) {
      await prisma.productVariant.createMany({
        data: variants.map((v: any) => ({
          productId: id,
          typeName: v.typeName,
          value: v.value,
          stockQty: v.stockQty ?? 0,
          price: v.price ?? existing.price,
        })),
      });
    }
  }

  const product = await prisma.product.update({
    where: { id },
    data: updateData,
    include: { variants: true },
  });

  // Notify seller of pending price approval if pricing was requested
  if ((priceChanged || mrpChanged) && !req.admin?.id && existing.status !== "PENDING_APPROVAL") {
    await prisma.notification.create({
      data: {
        sellerId: existing.sellerId,
        type: "PRODUCT" as any,
        title: `Price Change Requested: ${existing.name}`,
        body: `Your request to update price from ₹${Number(existing.price).toFixed(2)} to ₹${Number(updateData.pendingPrice).toFixed(2)} was sent to Admin. Your product remains Active at ₹${Number(existing.price).toFixed(2)} until approved.`,
        metadata: {
          productId: existing.id,
          sku: existing.sku,
          currentPrice: Number(existing.price),
          pendingPrice: Number(updateData.pendingPrice),
          pendingMrp: updateData.pendingMrp ? Number(updateData.pendingMrp) : undefined,
          status: "PRICE_PENDING_APPROVAL",
        },
      },
    }).catch(() => {});
  }

  res.json(product);
});

export const deleteProduct = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;

  const isSeller = Boolean(req.seller?.id);
  const isAdmin = Boolean(req.admin?.id);

  if (!isSeller && !isAdmin) {
    res.status(401).json({ error: "Seller or admin authentication required" });
    return;
  }

  const whereClause: Prisma.ProductWhereInput = { id };
  if (isSeller && !isAdmin) {
    whereClause.sellerId = req.seller!.id;
  }

  const existing = await prisma.product.findFirst({ where: whereClause });
  if (!existing) {
    res.status(404).json({ error: "Product not found or not owned by seller" });
    return;
  }

  // Hard-delete when there are no linked orders/returns; otherwise archive as INACTIVE
  // so historical order & return records remain intact.
  const [orderCount, returnCount] = await Promise.all([
    prisma.orderItem.count({ where: { productId: id } }),
    prisma.return.count({ where: { productId: id } }),
  ]);

  if (orderCount === 0 && returnCount === 0) {
    await prisma.$transaction([
      prisma.productVariant.deleteMany({ where: { productId: id } }),
      prisma.product.delete({ where: { id } }),
    ]);
    res.json({ message: "Product deleted successfully", deleted: true });
    return;
  }

  await prisma.product.update({
    where: { id },
    data: { status: "INACTIVE" },
  });

  res.json({ message: "Product archived (has existing order/return history)", archived: true });
});

export const updateVariant = asyncHandler(async (req: Request, res: Response) => {
  const { id, variantId } = req.params;
  const isSeller = Boolean(req.seller?.id);
  const isAdmin = Boolean(req.admin?.id);

  if (!isSeller && !isAdmin) {
    res.status(401).json({ error: "Seller or admin authentication required" });
    return;
  }

  const whereClause: Prisma.ProductWhereInput = { id };
  if (isSeller && !isAdmin) {
    whereClause.sellerId = req.seller!.id;
  }

  // Ensure the product belongs to this seller
  const product = await prisma.product.findFirst({ where: whereClause });
  if (!product) {
    res.status(404).json({ error: "Product not found or not owned by seller" });
    return;
  }

  const variant = await prisma.productVariant.findFirst({
    where: { id: variantId, productId: id },
  });
  if (!variant) {
    res.status(404).json({ error: "Variant not found" });
    return;
  }

  const { stockQty, price } = req.body;
  const priceChanged = price !== undefined && Math.abs(Number(price) - Number(variant.price ?? product.price)) > 0.001;

  if (priceChanged && !req.admin?.id) {
    await prisma.product.update({
      where: { id },
      data: { status: "PENDING_APPROVAL" },
    });
  }

  const updated = await prisma.productVariant.update({
    where: { id: variantId },
    data: {
      ...(stockQty !== undefined && { stockQty }),
      ...(price !== undefined && { price }),
    },
  });

  res.json(updated);
});

/**
 * GET /api/mall/products
 * Public Cikka Mall Catalog for Product Exploration & Single-Loop Exchanges
 */
export const listMallCatalogProducts = asyncHandler(async (req: Request, res: Response) => {
  const { page = "1", limit = "60", category, q } = req.query as any;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 60));
  const skip = (pageNum - 1) * limitNum;

  const where: Prisma.ProductWhereInput = {
    status: "ACTIVE", // Available in mall
    seller: { isSuspended: false },
  };

  if (category && category !== "ALL") {
    where.category = { contains: category, mode: "insensitive" };
  }

  if (q) {
    where.OR = [
      { name: { contains: q, mode: "insensitive" } },
      { category: { contains: q, mode: "insensitive" } },
      { sku: { contains: q, mode: "insensitive" } },
    ];
  }

  const [data, total] = await Promise.all([
    prisma.product.findMany({
      where,
      skip,
      take: limitNum,
      orderBy: { createdAt: "desc" },
      include: {
        variants: true,
        seller: {
          select: {
            id: true,
            businessName: true,
            onboardingStatus: true,
            isSpecialSeller: true,
            onboarding: {
              select: {
                businessCategory: true,
              },
            },
          },
        },
      },
    }),
    prisma.product.count({ where }),
  ]);

  res.json({
    data,
    meta: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum),
    },
  });
});

/**
 * POST /api/mall/quote
 * Authoritative price quote for Cikka Mall bag / checkout
 */
export const getMallQuote = asyncHandler(async (req: Request, res: Response) => {
  const { items, deliveryOption = "standard", useCashback = false, couponCode, useCiPoints = false } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    res.status(400).json({ success: false, code: "EMPTY_CART", error: "Your bag is empty." });
    return;
  }

  // Flag 30: an inactive / out-of-stock / suspended-seller product (or, in production, one with no weight) can't be quoted.
  try {
    await assertCartPurchasable(items);
  } catch (e: any) {
    if (sendCheckoutError(res, e)) return;
    throw e;
  }

  let subtotal = 0;
  let mrpTotal = 0;
  const lines: any[] = [];

  for (const item of items) {
    const qty = Math.max(1, Math.round(Number(item.qty) || 1));
    const productId = item.productId || item.id;
    let product: any = null;

    if (productId) {
      product = await prisma.product.findUnique({
        where: { id: productId },
        include: { variants: true },
      }).catch(() => null);
    }

    const quoteVariantId = item.variantId || item.variant_id || null;
    const quoteVariant = product && quoteVariantId ? (product.variants || []).find((v: any) => v.id === String(quoteVariantId)) : null;
    const unitPrice = product ? Number(quoteVariant?.price ?? product.price) : Number(item.unit_price || item.price || 0);
    const unitMrp = quoteVariant?.mrp ? Number(quoteVariant.mrp) : product?.mrp ? Number(product.mrp) : unitPrice;
    const lineTotal = unitPrice * qty;
    const lineMrpTotal = unitMrp * qty;

    subtotal += lineTotal;
    mrpTotal += lineMrpTotal;

    lines.push({
      product_id: productId,
      variant_id: item.variantId || null,
      variant: null,
      name: product?.name || item.name || "Item",
      brand: product?.brandName || null,
      seller_id: product?.sellerId || "cikka_default_seller",
      qty,
      unit_price: unitPrice,
      unit_price_paise: Math.round(unitPrice * 100),
      mrp: unitMrp,
      line_total: lineTotal,
      line_total_paise: Math.round(lineTotal * 100),
      line_mrp_total: lineMrpTotal,
      mrp_savings: Math.max(0, lineMrpTotal - lineTotal),
    });
  }

  const authUserId = (req as any).user?.id as string | undefined;

  if (useCashback && !authUserId) {
    res.status(401).json({
      success: false,
      code: "AUTH_REQUIRED_FOR_CASHBACK",
      error: "Sign in to use your cashback balance.",
    });
    return;
  }

  // Cashback discount spends ONLY from the Main Account's cash, read from the DB (never from the client).
  let cashbackBalance: number | null = null;
  if (authUserId) {
    try {
      const walletBal = await walletService.getBalance(authUserId);
      cashbackBalance = Math.max(0, Number(walletBal.mainCashRupees.toFixed(2)));
    } catch {
      cashbackBalance = 0;
    }
  }

  const cashbackDiscount = useCashback && cashbackBalance !== null ? computeMallCashbackDiscount(subtotal, cashbackBalance) : 0;
  const couponDiscount = 0;
  const ciPointsDiscount = 0;
  const totalDiscount = cashbackDiscount + couponDiscount + ciPointsDiscount;

  // Buyer Platform Fee: ₹9.99 + 18% GST (₹1.80) = ₹11.79
  const platformFee = DEFAULT_SETTLEMENT_CONFIG.customerPlatformFee;
  const platformFeeGst = round2(platformFee * (DEFAULT_SETTLEMENT_CONFIG.gstRate / 100));
  const platformFeeTotal = round2(platformFee + platformFeeGst);

  const total = Math.max(0, round2(subtotal + platformFeeTotal - totalDiscount));
  const totalPaise = Math.round(total * 100);

  // Deliverability of the buyer's pincode (null = could not check; never blocks on null).
  const quotePincode = String(req.body?.pincode || "").trim();
  const serviceable = /^\d{6}$/.test(quotePincode) ? await shipwayService.isPincodeServiceable(quotePincode) : null;
  const quoteId = `quote_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  res.status(200).json({
    success: true,
    quote_id: quoteId,
    currency: "INR",
    delivery_option: deliveryOption,
    lines,
    subtotal,
    subtotal_paise: Math.round(subtotal * 100),
    mrp_total: mrpTotal,
    mrp_savings: Math.max(0, mrpTotal - subtotal),
    discounts: {
      coupon: couponDiscount,
      cashback: cashbackDiscount,
      ci_points: ciPointsDiscount,
      total: totalDiscount,
      total_paise: Math.round(totalDiscount * 100),
    },
    fees: {
      platform_fee: platformFee,
      platform_fee_gst: platformFeeGst,
      platform_fee_total: platformFeeTotal,
    },
    cashback_balance: cashbackBalance,
    total,
    total_paise: totalPaise,
    requires_payment: total > 0,
    delivery: { pincode: quotePincode || null, serviceable },
    notes: serviceable === false ? ["We don't deliver to this pincode yet."] : [],
  });
});

