import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { OrderStatus, Prisma, WalletTxType } from "../generated/prisma/client";
import { metaWhatsAppService } from "../services/meta-whatsapp.service";
import { orderSlaService } from "../services/order-sla.service";
import {
  inferIndianStateFromPincode,
  isGenericCarrierDisplayLabel,
  resolveOrderExpressMode,
  shipwayService,
} from "../services/shipway.service";
import { ensureSellerShipwayWarehouse } from "../services/shipwayWarehouse.service";
import { walletService } from "../services/wallet.service";
import { asyncHandler } from "../utils/asyncHandler";
import { createUserNotificationSafely } from "../utils/userNotifications";

export const listOrders = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  const { page = "1", limit = "100", status, startDate, endDate, productId, search } = req.query as any;

  const pageNum = parseInt(page, 10) || 1;
  const limitNum = Math.min(parseInt(limit, 10) || 100, 1000);
  const skip = (pageNum - 1) * limitNum;

  const where: Prisma.OrderWhereInput = { sellerId };

  if (status && status !== "ALL") {
    where.status = status as OrderStatus;
  }

  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) {
      where.createdAt.gte = new Date(startDate);
    }
    if (endDate) {
      where.createdAt.lte = new Date(endDate);
    }
  }

  if (productId && productId !== "ALL") {
    where.items = {
      some: {
        productId: productId,
      },
    };
  }

  if (search && search.trim()) {
    const q = search.trim();
    where.OR = [
      { orderNumber: { contains: q, mode: "insensitive" } },
      { customerName: { contains: q, mode: "insensitive" } },
      { customerCity: { contains: q, mode: "insensitive" } },
      { items: { some: { product: { name: { contains: q, mode: "insensitive" } } } } },
      { items: { some: { product: { sku: { contains: q, mode: "insensitive" } } } } },
    ];
  }

  const [rawOrders, total] = await Promise.all([
    prisma.order.findMany({
      where,
      skip,
      take: limitNum,
      orderBy: { createdAt: "desc" },
      include: {
        items: { include: { product: true } },
      },
    }),
    prisma.order.count({ where }),
  ]);

  // Redact customer PII for Seller view while maintaining shipment metadata (Pincode, City, Delivery Partner, AWB, Status)
  const sanitizedOrders = rawOrders.map((order) => {
    return {
      ...order,
      status: order.status,
      trackingNumber: order.trackingNumber || null,
      courier: order.courier || "Bluedart / Delhivery (0.5kg)",
      customerName: "Cikka Customer",
      customerPhone: "••••••••••",
      customerEmail: "••••••••••",
      deliveryAddressRedacted: `${order.customerCity || "City"}, Pincode: ${(order as any).pincode || "Destination Pincode"}`,
    };
  });

  res.json({
    data: sanitizedOrders,
    meta: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum),
    },
  });
});

export const getOrder = asyncHandler(async (req: Request, res: Response) => {
  const order = await prisma.order.findFirst({
    where: { id: req.params.id, sellerId: req.seller!.id },
    include: { items: { include: { product: true } } },
  });
  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }

  // Redact customer PII for Seller view
  const sanitizedOrder = {
    ...order,
    status: order.status,
    trackingNumber: order.trackingNumber || null,
    courier: order.courier || "Bluedart / Delhivery (0.5kg)",
    customerName: "Cikka Customer",
    customerPhone: "••••••••••",
    customerEmail: "••••••••••",
    deliveryAddressRedacted: `${order.customerCity || "City"}, Pincode: ${(order as any).pincode || "Destination Pincode"}`,
  };

  res.json(sanitizedOrder);
});


export const createOrder = asyncHandler(async (req: Request, res: Response) => {
  const rawSellerId = req.seller?.id || req.body?.sellerId;
  let seller = null;

  if (rawSellerId) {
    seller = await prisma.seller.findFirst({
      where: {
        OR: [
          { id: rawSellerId },
          { onboarding: { applicationId: rawSellerId } },
          { businessName: { equals: rawSellerId, mode: "insensitive" } },
        ],
      },
    });
  }

  // Fallback to first registered seller if specific Cikka ID or rawSellerId is not found
  if (!seller) {
    seller = await prisma.seller.findFirst();
  }

  if (!seller) {
    res.status(400).json({ error: "No registered seller found in database to attach order to. Please complete onboarding first." });
    return;
  }

  const sellerId = seller.id;

  const { customerName, customerCity, totalAmount, customerEmail, customerPhone, deliveryAddress, pincode, sku, productId, items } = req.body;
  const orderNumber = `ORD-${Date.now().toString().slice(-6)}`;

  // Find product by SKU or productId if provided
  let targetProduct = null;
  if (sku) {
    targetProduct = await prisma.product.findFirst({
      where: { sku: { equals: sku, mode: "insensitive" } },
    });
  } else if (productId) {
    targetProduct = await prisma.product.findUnique({
      where: { id: productId },
    });
  }

  const finalAmount = totalAmount || (targetProduct ? Number(targetProduct.price) : 32989);
  const sla = orderSlaService.calculateSlaDeadlines();

  let order;
  try {
    order = await prisma.order.create({
      data: {
        sellerId,
        orderNumber,
        customerName: customerName || "Cikka Customer",
        customerEmail: customerEmail || null,
        customerPhone: customerPhone || null,
        customerCity: customerCity || "Mumbai",
        shippingAddress: deliveryAddress || null,
        pincode: pincode || null,
        totalAmount: finalAmount,
        status: OrderStatus.PENDING,
        courier: null,
        trackingNumber: null,
        packDeadline: sla.packDeadline,
        cancellationDeadline: sla.cancellationDeadline,
        ...(targetProduct && {
          items: {
            create: [
              {
                productId: targetProduct.id,
                quantity: 1,
                unitPrice: targetProduct.price,
              },
            ],
          },
        }),
      },
      include: {
        items: { include: { product: true } },
      },
    });
  } catch (dbError: any) {
    console.error(`[Order Creation DB Error]`, dbError);
    res.status(500).json({ error: dbError.message || "Failed to create order in database" });
    return;
  }

  // Automated Meta WhatsApp alert to seller
  const sellerPhone = seller.phone || (seller as any)?.onboarding?.signatoryMobile;
  const sellerBiz = seller.businessName || (seller as any)?.onboarding?.businessName || "Seller Partner";
  if (sellerPhone) {
    metaWhatsAppService.sendNewOrderAlert({
      sellerPhone,
      sellerName: sellerBiz,
      orderNumber,
      quantity: 1,
      productName: targetProduct?.name || "Curated Mall Product",
      skuId: targetProduct?.sku || "SKU-CIKKA",
      packDeadlineFormatted: sla.packDeadlineFormatted,
      cancellationDeadlineFormatted: sla.cancellationDeadlineFormatted,
    }).then((waRes) => {
      if (waRes.success && waRes.messageId) {
        prisma.order.update({
          where: { id: order.id },
          data: {
            whatsappNotifiedAt: new Date(),
            whatsappMessageId: waRes.messageId,
          },
        }).catch(() => { });
      }
    }).catch(() => { });
  }

  res.status(201).json({
    success: true,
    message: "Order created successfully. Ready to be packed by seller.",
    order,
  });
});

export const updateOrderStatus = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const sellerId = req.seller!.id;
  const { status, trackingNumber, courier } = req.body;

  const order = await prisma.order.findFirst({
    where: { id, sellerId },
    include: {
      items: { include: { product: true } },
      seller: { include: { onboarding: true } },
      settlements: { select: { ledgerBreakdown: true }, take: 1 },
    },
  });

  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }

  let assignedAwb = trackingNumber || order.trackingNumber;
  let assignedCourier = courier || order.courier;
  let assignedShipwayOrderId = order.shipwayOrderId;
  let assignedShipwayShipmentId = order.shipwayShipmentId;
  let assignedLabelUrl = order.shippingLabelUrl;

  // When seller packs or dispatches the order, request REAL carrier allocation & label from Shipway
  if ((status === "PACKED" || status === "SHIPPED") && !assignedAwb) {
    const sellerWh = await ensureSellerShipwayWarehouse(order.sellerId).catch(() => null);
    const fromPincode = sellerWh?.pickupPincode || (order.seller?.onboarding?.pickupAddress as any)?.pincode || "";
    const toPincode = order.pincode || "";
    const toAddress = order.shippingAddress || (order.customerCity ? `${order.customerCity} ${toPincode}`.trim() : "");
    const toEmail = order.customerEmail || "customer@cikka.club";
    const toPhone = order.customerPhone || "";

    // Preserve Express 24-48h mode from settlement/order/request and avoid passing generic UI labels as courier
    const isExpressOrder = resolveOrderExpressMode(order, req.body.shippingMode);
    const carrierHint = isGenericCarrierDisplayLabel(assignedCourier) ? undefined : assignedCourier || undefined;

    const toState = inferIndianStateFromPincode(toPincode, order.customerCity || "");

    const pushRes = await shipwayService.pushOrderData({
      order_id: order.orderNumber,
      customer_name: order.customerName,
      customer_email: toEmail,
      customer_phone: toPhone,
      delivery_address: toAddress,
      city: order.customerCity || "",
      state: toState,
      pincode: toPincode,
      pickup_pincode: fromPincode,
      warehouse_id: sellerWh?.warehouseId,
      return_warehouse_id: sellerWh?.warehouseId,
      shipping_mode: isExpressOrder ? "express_24_48h" : "standard",
      total_amount: Number(order.totalAmount),
      carrier_name: carrierHint,
      products: order.items?.map((it) => ({
        product: it.product?.name || "Catalog Product",
        price: Number(it.unitPrice),
        product_code: it.product?.sku || "SKU",
        product_quantity: it.quantity,
      })),
    });

    if (pushRes.status === "failed") {
      res.status(400).json({
        error: `Shipway Allocation Failed: ${pushRes.message || "Shipway could not create shipment. Please check courier integrations and wallet balance."}`,
      });
      return;
    }

    assignedAwb = pushRes.awb_number || assignedAwb;
    assignedCourier = pushRes.carrier_name || assignedCourier || "Shipway Courier";
    assignedShipwayOrderId = pushRes.shipway_order_id || assignedShipwayOrderId;
    assignedShipwayShipmentId = pushRes.shipway_shipment_id || assignedShipwayShipmentId;
    assignedLabelUrl = pushRes.label_url || assignedLabelUrl;
  }

  const updatedOrder = await prisma.order.update({
    where: { id },
    data: {
      status,
      trackingNumber: assignedAwb,
      courier: assignedCourier,
      shipwayOrderId: assignedShipwayOrderId,
      shipwayShipmentId: assignedShipwayShipmentId,
      shippingLabelUrl: assignedLabelUrl,
    },
  });

  if (updatedOrder.userId) {
    const firstItemRow = await prisma.orderItem.findFirst({
      where: { orderId: updatedOrder.id },
      include: { product: { select: { name: true } } },
    });
    const productLabel = firstItemRow?.product?.name || "Cikka Mall Order";
    const statusLabelMap: Record<string, { title: string; body: string }> = {
      PACKED: {
        title: `Order Packed · ${productLabel}`,
        body: `Your item has been packed${assignedCourier ? ` and assigned to ${assignedCourier}` : ""}.`,
      },
      SHIPPED: {
        title: `Order Dispatched · ${productLabel}`,
        body: `${assignedAwb ? `Tracking AWB ${assignedAwb} via ${assignedCourier || "Courier"}. ` : ""}Tap to track live delivery progress.`,
      },
      OUT_FOR_DELIVERY: {
        title: `Out for Delivery · ${productLabel}`,
        body: "Your package is out for delivery today.",
      },
      DELIVERED: {
        title: `Order Delivered · ${productLabel}`,
        body: "Your Cikka Mall delivery is complete. Tap to view your order.",
      },
      CANCELLED: {
        title: `Order Cancelled · ${productLabel}`,
        body: "This order was cancelled. Tap to review order & refund details.",
      },
    };
    const msg = statusLabelMap[String(status).toUpperCase()];
    if (msg) {
      await createUserNotificationSafely({
        userId: updatedOrder.userId,
        category: "orders",
        title: msg.title,
        body: msg.body,
        screen: "orders",
        params: {
          highlightOrderId: updatedOrder.id,
          orderNumber: updatedOrder.orderNumber,
        },
        actionLabel: "Track Order",
        metadata: {
          orderId: updatedOrder.id,
          orderNumber: updatedOrder.orderNumber,
          status: String(status),
          awb: assignedAwb,
          courier: assignedCourier,
        },
      });
    }
  }

  const labelUrl = assignedAwb ? `https://app.shipway.com/label/${encodeURIComponent(assignedAwb)}` : null;
  if (status === "PACKED" && labelUrl) {
    const sellerPhone = order.seller?.phone || (order.seller?.onboarding as any)?.signatoryMobile;
    if (sellerPhone) {
      metaWhatsAppService.sendShippingLabelDocument({
        sellerPhone,
        orderNumber: order.orderNumber,
        awbNumber: assignedAwb,
        courierName: assignedCourier,
        labelUrl,
      }).catch((waErr: any) => {
        console.warn(`[WhatsApp Label Dispatch Notice] Order #${order.orderNumber}:`, waErr.message);
      });
    }
  }
  res.json({
    ...updatedOrder,
    labelUrl,
  });
});
/**
 * GET /api/user/orders or /api/orders/user
 * Fetch authenticated user's order history with real-time tracking progression
 */
export const listUserOrders = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;

  // Orders are only ever looked up for the authenticated user (never by a phone number in the query)
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required to view orders" });
    return;
  }

  const authUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { phone: true, email: true },
  });
  const cleanPhone = String(authUser?.phone || "").replace(/\D/g, "").slice(-10);
  const userEmail = String(authUser?.email || "").trim();

  const orders = await prisma.order.findMany({
    where: {
      OR: [
        { userId },
        ...(cleanPhone ? [{ userId: null, customerPhone: { contains: cleanPhone } }] : []),
        ...(userEmail ? [{ userId: null, customerEmail: { equals: userEmail, mode: "insensitive" as const } }] : []),
      ],
    },
    orderBy: { createdAt: "desc" },
    include: {
      items: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              imageUrls: true,
              price: true,
              sku: true,
              category: true,
              brandName: true,
            },
          },
        },
      },
      seller: {
        select: {
          businessName: true,
        },
      },
    },
  });

  const formattedOrders = orders.map((o) => {
    const isPending = o.status === OrderStatus.PENDING;
    const isPacked = o.status === OrderStatus.PACKED;
    const isShipped = o.status === OrderStatus.SHIPPED;
    const isDelivered = o.status === OrderStatus.DELIVERED;
    const isCancelled = o.status === OrderStatus.CANCELLED;

    const trackingHistory = [
      {
        step: "Order Confirmed",
        date: new Date(o.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }),
        done: true,
        current: isPending,
      },
      {
        step: "Packed & Handed to Carrier",
        date: isPacked || isShipped || isDelivered ? "Dispatched from Warehouse" : "Awaiting Packaging",
        done: isPacked || isShipped || isDelivered,
        current: isPacked,
      },
      {
        step: o.courier ? `In Transit (${o.courier})` : "In Transit",
        date: o.trackingNumber ? `AWB #${o.trackingNumber}` : "Carrier allocation in progress",
        done: isShipped || isDelivered,
        current: isShipped,
      },
      {
        step: "Out for Delivery",
        date: isDelivered ? "Reached Destination Hub" : "En route to delivery address",
        done: isDelivered,
        current: false,
      },
      {
        step: "Delivered",
        date: o.deliveredAt ? new Date(o.deliveredAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "Estimated 2-3 business days",
        done: isDelivered,
        current: isDelivered,
      },
    ];

    const firstItem = o.items[0];
    const rawImages = firstItem?.product?.imageUrls;
    let resolvedImage = "";
    if (Array.isArray(rawImages) && rawImages.length > 0) resolvedImage = String(rawImages[0]);
    else if (typeof rawImages === "string") {
      try {
        const p = JSON.parse(rawImages);
        resolvedImage = Array.isArray(p) ? String(p[0]) : rawImages;
      } catch {
        resolvedImage = rawImages;
      }
    }

    return {
      id: o.orderNumber || o.id,
      internalId: o.id,
      title: firstItem?.product?.name || "Cikka Mall Curated Order",
      brand: firstItem?.product?.brandName || o.seller?.businessName || "Cikka Mall",
      variant: firstItem?.variantId || "Standard",
      image: resolvedImage || "https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=800&q=80",
      price: `₹${Number(o.totalAmount).toLocaleString("en-IN")}`,
      totalAmount: Number(o.totalAmount),
      shippingAddress: o.shippingAddress || null,
      customerCity: o.customerCity || null,
      pincode: o.pincode || null,
      createdAt: o.createdAt.toISOString(),
      deliveredAt: o.deliveredAt ? o.deliveredAt.toISOString() : null,
      date: new Date(o.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }),
      status: o.status,
      statusText: o.status === OrderStatus.DELIVERED ? "Delivered" : o.status === OrderStatus.SHIPPED ? "In Transit" : o.status === OrderStatus.PACKED ? "Packed" : o.status === OrderStatus.CANCELLED ? "Cancelled" : "Confirmed",
      statusSubtext: o.status === OrderStatus.DELIVERED
        ? `Delivered on ${o.deliveredAt ? new Date(o.deliveredAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "recent"}`
        : o.trackingNumber
          ? `${o.courier || "Carrier"} (AWB #${o.trackingNumber})`
          : "Preparing for dispatch",
      courier: o.courier || "Shipway Automated Dispatch",
      trackingNumber: o.trackingNumber,
      shipwayOrderId: o.shipwayOrderId || o.orderNumber || o.id,
      shipwayShipmentId: o.shipwayShipmentId || null,
      shippingLabelUrl: o.shippingLabelUrl || null,
      trackingHistory,
      items: o.items.map((it) => ({
        id: it.id,
        productId: it.productId,
        name: it.product?.name || "Product",
        quantity: it.quantity,
        unitPrice: Number(it.unitPrice),
      })),
      canCancel: isPending || isPacked,
      // Address can change only before the seller packs (no AWB yet). Server re-checks the whole checkout.
      canEditAddress: isAddressEditable(o),
    };
  });

  res.status(200).json({
    success: true,
    orders: formattedOrders,
    count: formattedOrders.length,
  });
});

/**
 * POST /api/user/orders/:id/cancel
 * Cancel an order if it is still PENDING or PACKED
 */
export const cancelUserOrder = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required to cancel an order" });
    return;
  }

  const order = await prisma.order.findFirst({
    where: {
      OR: [{ id }, { orderNumber: id }],
      userId,
    },
    include: { items: true },
  });

  if (!order) {
    res.status(404).json({ success: false, error: "Order not found" });
    return;
  }

  if (order.status === OrderStatus.SHIPPED || order.status === OrderStatus.DELIVERED) {
    res.status(400).json({
      success: false,
      error: "Order has already been dispatched and cannot be cancelled directly. Please initiate an exchange or return upon delivery.",
    });
    return;
  }

  if (order.status !== OrderStatus.PENDING && order.status !== OrderStatus.PACKED) {
    res.status(400).json({ success: false, error: `Order cannot be cancelled in status ${order.status}` });
    return;
  }

  // Transition atomically so a repeated or concurrent cancel can't restore points/stock twice
  const { count } = await prisma.order.updateMany({
    where: { id: order.id, status: { in: [OrderStatus.PENDING, OrderStatus.PACKED] } },
    data: { status: OrderStatus.CANCELLED },
  });
  if (count === 0) {
    res.status(409).json({ success: false, error: "Order status changed; please refresh and try again" });
    return;
  }

  // Check if this was a Rewards Store order (starts with ORD-RW- or customerName includes RDM-)
  const isRewardOrder =
    order.orderNumber.startsWith("ORD-RW-") ||
    Boolean(order.customerName && order.customerName.includes("RDM-"));

  if (isRewardOrder && order.userId) {
    const pointsToRefund = Math.round(Number(order.totalAmount));
    if (pointsToRefund > 0) {
      await walletService
        .creditPoints(order.userId, pointsToRefund, WalletTxType.EARN_ADMIN, {
          description: "Order Cancelled • Points Restored",
          idempotencyKey: `ORDER_CANCEL_REFUND:${order.id}`,
          orderId: order.id,
        })
        .catch((err: any) => {
          console.warn(`[cancelUserOrder] Points rollback warning: ${err.message}`);
        });
    }

    // Restore inventory
    if (order.items && order.items.length > 0) {
      for (const it of order.items) {
        await prisma.product
          .update({
            where: { id: it.productId },
            data: { stockQty: { increment: it.quantity } },
          })
          .catch(() => { });
      }
    }
  }

  const updated = await prisma.order.findUnique({ where: { id: order.id } });

  res.status(200).json({
    success: true,
    message: "Order cancelled successfully",
    order: updated,
  });
});

// ─── Customer delivery-address change (before the seller packs) ─────────────────

/** Max address changes per order. */
export const MAX_ADDRESS_CHANGES_PER_ORDER = 2;

/**
 * Orders from one checkout share the Razorpay order id: "order_X" (single item) or
 * "order_X-1", "order_X-2"… (one per item/seller). Other order sources stand alone.
 */
export function checkoutRefOf(orderNumber: string): string {
  return /^order_[A-Za-z0-9]+-\d+$/.test(orderNumber) ? orderNumber.replace(/-\d+$/, "") : orderNumber;
}

/** An order's address can change only while it's PENDING and no courier is booked (no AWB). */
export function isAddressEditable(o: { status: OrderStatus; trackingNumber: string | null }): boolean {
  return o.status === OrderStatus.PENDING && !o.trackingNumber;
}

const addressInput = (body: any) => {
  const s = (v: unknown, max: number) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
  const a = {
    name: s(body?.name, 100),
    phone: String(body?.phone ?? "").replace(/\D/g, "").slice(-10),
    line: s(body?.line ?? body?.addressLine ?? body?.address, 300),
    landmark: s(body?.landmark, 120),
    city: s(body?.city, 80),
    state: s(body?.state, 80),
    pincode: String(body?.pincode ?? "").replace(/\D/g, ""),
  };
  const errors: string[] = [];
  if (a.name.length < 2) errors.push("Enter the recipient's name");
  if (!/^[6-9]\d{9}$/.test(a.phone)) errors.push("Enter a valid 10-digit mobile number");
  if (a.line.length < 5) errors.push("Enter the full address (house, street, area)");
  if (a.city.length < 2) errors.push("Enter the city");
  if (a.state.length < 2) errors.push("Enter the state");
  if (!/^[1-9]\d{5}$/.test(a.pincode)) errors.push("Enter a valid 6-digit pincode");
  return { a, errors };
};

const formatAddress = (a: { line: string; landmark: string; city: string; state: string; pincode: string }) =>
  [a.line, a.landmark && `Near ${a.landmark}`, a.city, `${a.state} - ${a.pincode}`].filter(Boolean).join(", ");

/**
 * PATCH /api/user-orders/:id/shipping-address
 * Changes the delivery address of this order AND every other order from the same checkout.
 * Allowed only while every one of them is still PENDING with no courier booked; once the seller
 * packs (AWB + label generated) the user must contact support instead.
 */
export const updateUserOrderAddress = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  const { a, errors } = addressInput(req.body);
  if (errors.length) {
    res.status(400).json({ success: false, error: errors[0], errors });
    return;
  }

  const order = await prisma.order.findFirst({
    where: { OR: [{ id: req.params.id }, { orderNumber: req.params.id }], userId },
  });
  if (!order) {
    res.status(404).json({ success: false, error: "Order not found" });
    return;
  }

  const checkoutRef = checkoutRefOf(order.orderNumber);
  const group = await prisma.order.findMany({
    where: {
      userId,
      status: { not: OrderStatus.CANCELLED },
      OR: [{ orderNumber: checkoutRef }, { orderNumber: { startsWith: `${checkoutRef}-` } }],
    },
  });
  const orders = group.length ? group : [order];

  const locked = orders.filter((o) => !isAddressEditable(o));
  if (locked.length) {
    res.status(409).json({
      success: false,
      code: "ALREADY_PACKED",
      error: "This order has already been packed by the seller, so the address can't be changed in the app. Please contact support.",
      orders: locked.map((o) => o.orderNumber),
    });
    return;
  }

  const changesSoFar = await prisma.orderAddressChange.count({ where: { orderId: order.id } });
  if (changesSoFar >= MAX_ADDRESS_CHANGES_PER_ORDER) {
    res.status(429).json({
      success: false,
      code: "LIMIT_REACHED",
      error: `You can change the delivery address only ${MAX_ADDRESS_CHANGES_PER_ORDER} times per order. Please contact support.`,
    });
    return;
  }

  // Shipway must be able to deliver to the new pincode.
  const svc = await shipwayService.checkPincodeServiceable(a.pincode);
  if (svc.status !== "success") {
    res.status(503).json({ success: false, error: "Couldn't verify delivery to this pincode right now. Please try again." });
    return;
  }
  const list = Array.isArray(svc.serviceability) ? svc.serviceability : [];
  const deliverable = list.some((c: any) => c && c.serviceable !== false && c.prepaid !== false);
  if (!deliverable) {
    res.status(400).json({ success: false, code: "NOT_SERVICEABLE", error: `Sorry, we can't deliver to pincode ${a.pincode} yet.` });
    return;
  }

  const shippingAddress = formatAddress(a);
  const newAddress = { ...a, shippingAddress };
  try {
    await prisma.$transaction(async (tx) => {
      for (const o of orders) {
        // Conditional update: fails if the seller packed it in the meantime.
        const { count } = await tx.order.updateMany({
          where: { id: o.id, userId, status: OrderStatus.PENDING, trackingNumber: null },
          data: {
            shippingAddress,
            pincode: a.pincode,
            customerCity: `${a.city} (${a.pincode})`,
            customerName: a.name,
            customerPhone: a.phone,
          },
        });
        if (count === 0) throw new Error("ALREADY_PACKED");
        await tx.orderAddressChange.create({
          data: {
            orderId: o.id,
            orderNumber: o.orderNumber,
            checkoutRef,
            userId,
            oldAddress: {
              name: o.customerName,
              phone: o.customerPhone,
              shippingAddress: o.shippingAddress,
              pincode: o.pincode,
              customerCity: o.customerCity,
            },
            newAddress,
          },
        });
      }
    });
  } catch (err: any) {
    if (err?.message === "ALREADY_PACKED") {
      res.status(409).json({
        success: false,
        code: "ALREADY_PACKED",
        error: "The seller just packed this order, so the address can't be changed in the app. Please contact support.",
      });
      return;
    }
    throw err;
  }

  await createUserNotificationSafely({
    userId,
    category: "orders",
    title: "Delivery address updated",
    body: `Your order${orders.length > 1 ? "s" : ""} will be delivered to ${a.city} - ${a.pincode}.`,
    screen: "orders",
    actionLabel: "View Order",
    metadata: { type: "ORDER_ADDRESS_CHANGED", orderNumber: order.orderNumber, orderNumbers: orders.map((o) => o.orderNumber) },
  }).catch(() => {});

  res.json({
    success: true,
    shippingAddress,
    pincode: a.pincode,
    updatedOrders: orders.map((o) => o.orderNumber),
    changesLeft: Math.max(0, MAX_ADDRESS_CHANGES_PER_ORDER - changesSoFar - 1),
  });
});
