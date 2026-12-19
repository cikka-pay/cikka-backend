import { Request, Response } from "express";
import { REWARD_LOCKED_ERROR } from "../services/orderRewardLock.service";
import { prisma } from "../config/prisma";
import { NotificationType, OrderStatus, Prisma, WalletTxType } from "../generated/prisma/client";
import { metaWhatsAppService } from "../services/meta-whatsapp.service";
import { orderSlaService } from "../services/order-sla.service";
import {
  inferIndianStateFromPincode,
  isGenericCarrierDisplayLabel,
  shipwayService,
} from "../services/shipway.service";
import { recordShippingVarianceAtPack } from "../services/shippingVariance.service";
import { ensureOrderShipwayWarehouse, ensureSellerShipwayWarehouse } from "../services/shipwayWarehouse.service";
import { walletService } from "../services/wallet.service";
import { razorpayService } from "../services/razorpay.service";
import { razorpayRouteService } from "../services/razorpayRoute.service";
import { RewardsCalcService } from "../services/rewardsCalc.service";
import { restoreMallCashbackForOrder } from "../services/mallCashback.service";
import { paymentOrderIdOf, reverseMallPurchaseRewards } from "../services/orderRewardsReversal.service";
import { DEFAULT_SETTLEMENT_CONFIG } from "../services/settlementCalculator.service";
import { settleOrderCancellation, settleRtoReversal, markRtoReversalPending, restockOrderItems, isRewardsStoreOrder, CART_PLATFORM_FEE_TOTAL, isWholeCartCancelled } from "../services/orderSettlement.service";
import { canTransition, startDeliveryHold } from "../services/orderStatusMachine";
import { buildItemFlags, MAX_EXCHANGES_PER_ORDER } from "../services/returnEligibility.service";
import { availableReturnQty } from "../services/returnMath";
import { applySellerStrike } from "../services/sellerOrderOps.service";
import { resolvePackAwb } from "../services/packBooking.service";
import { asyncHandler } from "../utils/asyncHandler";
import { createUserNotificationSafely } from "../utils/userNotifications";
import { notifyOrderMilestone } from "../services/notificationTriggers.service";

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
  const { status, courier } = req.body;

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

  // Status can only move forward (see services/orderStatusMachine.ts).
  if (status && !canTransition(order.status, status as OrderStatus)) {
    res.status(400).json({
      success: false,
      code: "INVALID_STATUS_TRANSITION",
      error: `An order that is ${order.status} can't be changed to ${status}.`,
    });
    return;
  }

  // Seller cancellation (dashboard): shared with the WhatsApp [Cancel Order] button.
  if (status === OrderStatus.CANCELLED && order.status !== OrderStatus.CANCELLED) {
    const result = await cancelOrderBySeller(order, "Cancelled by seller from the dashboard");
    if (!result.ok) {
      res.status(result.httpStatus).json({ success: false, code: result.code, error: result.error });
      return;
    }
    res.status(200).json({ success: true, data: result.order });
    return;
  }

  // RETURNED: only an RTO (courier returned a SHIPPED parcel) can be set by the seller, and it runs the full money path
  // (restock + refund + reward reversal + transfer reversal). Delivered orders go through the customer return flow.
  if (status === OrderStatus.RETURNED && order.status !== OrderStatus.RETURNED) {
    if (order.status !== OrderStatus.SHIPPED) {
      res.status(400).json({ success: false, code: "USE_RETURNS_FLOW", error: "Delivered orders are returned through the customer return request flow." });
      return;
    }
    const moved = await prisma.order.updateMany({ where: { id: order.id, status: OrderStatus.SHIPPED }, data: { status: OrderStatus.RETURNED } });
    if (moved.count === 1) {
      try {
        await restockOrderItems(order.id);
        await settleRtoReversal(order);
      } catch (e: any) {
        console.error(`[updateOrderStatus RTO][ALERT] #${order.orderNumber}: ${e.message}. Flagged for retry sweep.`);
        await markRtoReversalPending(order).catch(() => {});
      }
    }
    const done = await prisma.order.findUnique({ where: { id: order.id } });
    res.json({ ...done, labelUrl: null });
    return;
  }

  // The AWB only ever comes from Shipway (booked below or already stored on the order); a client-sent trackingNumber is ignored.
  let assignedAwb = order.trackingNumber;
  let assignedCourier = courier || order.courier;
  let assignedShipwayOrderId = order.shipwayOrderId;
  let assignedShipwayShipmentId = order.shipwayShipmentId;
  let assignedLabelUrl = order.shippingLabelUrl;
  let bookedNowFromPincode: string | null = null;

  // When seller packs or dispatches the order, request REAL carrier allocation & label from Shipway
  if ((status === "PACKED" || status === "SHIPPED") && !assignedAwb) {
    const sellerWh = await ensureOrderShipwayWarehouse(order).catch(() => null);
    const fromPincode = sellerWh?.pickupPincode || (order.seller?.onboarding?.pickupAddress as any)?.pincode || "";
    const toPincode = order.pincode || "";
    const toAddress = order.shippingAddress || (order.customerCity ? `${order.customerCity} ${toPincode}`.trim() : "");
    const toEmail = order.customerEmail || "customer@cikka.club";
    const toPhone = order.customerPhone || "";

    // Don't pass generic UI labels ("Standard Delivery") as a courier hint.
    const carrierHint = isGenericCarrierDisplayLabel(assignedCourier) ? undefined : assignedCourier || undefined;

    const toState = inferIndianStateFromPincode(toPincode, order.customerCity || "");

    const outcome = await resolvePackAwb(assignedAwb, () => shipwayService.pushOrderData({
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
      total_amount: Number(order.totalAmount),
      carrier_name: carrierHint,
      products: order.items?.map((it) => ({
        product: it.product?.name || "Catalog Product",
        price: Number(it.unitPrice),
        product_code: it.product?.sku || "SKU",
        product_quantity: it.quantity,
      })),
    }));

    if (!outcome.ok) {
      if (outcome.code === "AWB_NOT_GENERATED") {
        console.error(`[Pack][ALERT] Shipway returned success without an AWB for order #${order.orderNumber}; order left ${order.status}.`);
        res.status(502).json({ error: outcome.message, code: "AWB_NOT_GENERATED", retryable: true });
        return;
      }
      res.status(400).json({
        error: `Shipway Allocation Failed: ${outcome.message || "Shipway could not create shipment. Please check courier integrations and wallet balance."}`,
      });
      return;
    }

    const pushRes = outcome.push as NonNullable<typeof outcome.push>;
    assignedAwb = outcome.awb;
    assignedCourier = pushRes.carrier_name || assignedCourier || "Shipway Courier";
    assignedShipwayOrderId = pushRes.shipway_order_id || assignedShipwayOrderId;
    assignedShipwayShipmentId = pushRes.shipway_shipment_id || assignedShipwayShipmentId;
    assignedLabelUrl = pushRes.label_url || assignedLabelUrl;
    bookedNowFromPincode = fromPincode || null;
  }

  const markDelivered = status === OrderStatus.DELIVERED && order.status !== OrderStatus.DELIVERED;
  const deliveredAt = markDelivered ? order.deliveredAt || new Date() : undefined;

  const updatedOrder = await prisma.order.update({
    where: { id },
    data: {
      status,
      ...(deliveredAt && { deliveredAt }),
      trackingNumber: assignedAwb,
      courier: assignedCourier,
      shipwayOrderId: assignedShipwayOrderId,
      shipwayShipmentId: assignedShipwayShipmentId,
      shippingLabelUrl: assignedLabelUrl,
    },
  });

  // Flag 42: re-check the shipping charge against the courier actually booked (never blocks Pack).
  if (bookedNowFromPincode) {
    await recordShippingVarianceAtPack(order, assignedCourier, bookedNowFromPincode);
  }

  // Manual "Delivered" starts the T+7 payout hold, same as the courier's delivery event.
  if (deliveredAt) {
    await startDeliveryHold(updatedOrder, deliveredAt).catch((e) =>
      console.warn(`[updateOrderStatus] T+7 hold for #${updatedOrder.orderNumber}: ${e.message}`)
    );
  }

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
    const statusKey = String(status).toUpperCase();
    const msg = statusLabelMap[statusKey];
    const engineKind = ({ SHIPPED: "SHIPPED", OUT_FOR_DELIVERY: "OFD", DELIVERED: "DELIVERED", CANCELLED: "CANCELLED" } as Record<string, any>)[statusKey];
    if (engineKind) {
      await notifyOrderMilestone({ userId: updatedOrder.userId, orderId: updatedOrder.id, orderNo: updatedOrder.orderNumber, kind: engineKind, product: productLabel });
    } else if (msg) {
      await createUserNotificationSafely({
        userId: updatedOrder.userId,
        category: "orders",
        templateKey: statusKey === "CANCELLED" ? "ORDER_CANCELLED_STATUS" : `ORDER_${statusKey}`,
        vars: {
          product: productLabel,
          courierPhrase: assignedCourier ? ` and assigned to ${assignedCourier}` : "",
          trackingPhrase: assignedAwb ? `Tracking AWB ${assignedAwb} via ${assignedCourier || "Courier"}. ` : "",
        },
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
        awbNumber: assignedAwb as string,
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
              returnPolicy: true,
            },
          },
        },
      },
      returns: {
        select: {
          id: true, orderItemId: true, productId: true, quantity: true, status: true, isExchange: true, settledAt: true, reason: true, createdAt: true,
          evidencePhotos: true, resolution: true, isDamageClaim: true, slaDueAt: true, replacementOrderId: true,
          replacementOrder: { select: { id: true, orderNumber: true, status: true } },
        },
      },
      seller: {
        select: {
          businessName: true,
        },
      },
    },
  });

  const flagNow = new Date();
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

    const itemFlags = o.items.map((it) => {
      const openQty = (o.returns || [])
        .filter((r) => !r.isExchange && r.status === "REQUESTED" && (r.orderItemId ? r.orderItemId === it.id : r.productId === it.productId))
        .reduce((n, r) => n + (r.quantity || 1), 0);
      const flags = buildItemFlags(o as any, { quantity: it.quantity, returnedQty: it.returnedQty, openQty, product: it.product as any }, flagNow);
      return { it, flags, returnedQty: it.returnedQty, returnableQty: availableReturnQty(it, openQty), openReturn: openQty > 0 };
    });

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
      isReplacement: !!(o as any).isReplacement,
      damageClaims: (o.returns || []).filter((r: any) => r.isDamageClaim).map((r: any) => ({
        returnId: r.id, status: r.status, resolution: r.resolution, evidencePhotos: r.evidencePhotos, slaDueAt: r.slaDueAt,
        replacementOrderId: r.replacementOrderId, replacementOrderNumber: r.replacementOrder?.orderNumber ?? null, replacementStatus: r.replacementOrder?.status ?? null,
      })),
      parentOrderId: (o as any).parentOrderId ?? null,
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
      statusText: o.status === OrderStatus.DELIVERED ? "Delivered" : o.status === OrderStatus.RETURNED ? "Returned" : o.status === OrderStatus.SHIPPED ? "In Transit" : o.status === OrderStatus.PACKED ? "Packed" : o.status === OrderStatus.CANCELLED ? "Cancelled" : "Confirmed",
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
      items: itemFlags.map(({ it, flags, returnedQty, returnableQty, openReturn }) => ({
        id: it.id,
        productId: it.productId,
        variantId: it.variantId ?? null,
        name: it.product?.name || "Product",
        quantity: it.quantity,
        unitPrice: Number(it.unitPrice),
        returnedQty,
        returnableQty,
        hasActiveReturn: openReturn,
        canReturn: flags.canReturn,
        canReportDamage: flags.canReportDamage,
        canExchange: flags.canExchange,
        returnWindowEnded: flags.returnWindowEnded,
        returnWindowEndsAt: flags.returnWindowEndsAt,
        returnPolicy: flags.returnPolicy,
        returnBlockedCode: flags.returnCode,
        exchangeBlockedCode: flags.exchangeCode,
        rewardWithdrawn: Boolean(o.rewardLockedAt),
      })),
      canCancel: (isPending || isPacked) && !o.rewardLockedAt,
      canReturn: itemFlags.some((x) => x.flags.canReturn),
      canReportDamage: itemFlags.some((x) => x.flags.canReportDamage),
      canExchange: itemFlags.some((x) => x.flags.canExchange),
      returnWindowEnded: itemFlags.length > 0 && itemFlags.every((x) => x.flags.returnWindowEnded) && (isDelivered || o.status === OrderStatus.RETURNED),
      returnWindowEndsAt: itemFlags.map((x) => x.flags.returnWindowEndsAt).filter(Boolean).sort().pop() ?? null,
      returnPolicy: Array.from(new Set(itemFlags.map((x) => x.flags.returnPolicy))).join(", "),
      exchangesUsed: o.exchangeCount,
      exchangesLeft: Math.max(0, MAX_EXCHANGES_PER_ORDER - o.exchangeCount),
      returnedSummary: { returnedQty: itemFlags.reduce((n, x) => n + x.returnedQty, 0), totalQty: o.items.reduce((n, i) => n + i.quantity, 0) },
      // Return & cancellation locked after an early CI Points redemption (server-side record).
      rewardWithdrawn: Boolean(o.rewardLockedAt),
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
/**
 * If the seller already packed the order, it is booked in Shipway: cancel it there first.
 * ok=false means Shipway refused (courier already picked it up) and the order must NOT be cancelled.
 */
export async function cancelInShipwayIfBooked(order: { orderNumber: string; status: OrderStatus; trackingNumber: string | null; shipwayOrderId: string | null }) {
  const booked = order.status === OrderStatus.PACKED || Boolean(order.trackingNumber) || Boolean(order.shipwayOrderId);
  if (!booked) return { ok: true, message: "Not booked in Shipway" };
  return shipwayService.cancelOrder({ orderNumber: order.orderNumber, awb: order.trackingNumber });
}

/** Statuses from which a buyer may still cancel: the parcel has not left the seller yet. */
const CANCELLABLE_STATUSES: OrderStatus[] = [OrderStatus.PENDING, OrderStatus.PACKED];

const CANCEL_REASONS: Record<string, string> = {
  mistake: "Ordered by mistake",
  delay: "Delivery time is longer than expected",
  mind: "Changed my mind / Want different product",
  address: "Incorrect shipping address entered",
  offer: "Found better privilege / redemption offer",
};

export { settleOrderCancellation };

/**
 * A seller cancels an order (dashboard or WhatsApp). Same money path as a buyer cancellation:
 * cancel in Shipway if packed → mark CANCELLED → restore stock → refund the buyer, give back CI Points /
 * cashback used, take back rewards earned, reverse the payout → notify the buyer → seller strike
 * (3 strikes suspends the store).
 */
export async function cancelOrderBySeller(
  order: any,
  reason: string
): Promise<
  | { ok: true; order: any; strikes: number }
  | { ok: false; httpStatus: number; code: string; error: string }
> {
  if (order.isReplacement) {
    return { ok: false, httpStatus: 400, code: "REPLACEMENT_NOT_CANCELLABLE", error: "A free replacement for a damage claim can't be cancelled. Dispatch it, or contact Cikka support." };
  }
  if (!CANCELLABLE_STATUSES.includes(order.status)) {
    return { ok: false, httpStatus: 400, code: "ORDER_ALREADY_DISPATCHED", error: `An order that is ${order.status} can't be cancelled.` };
  }
  const shipwayCancel = await cancelInShipwayIfBooked(order);
  if (!shipwayCancel.ok) {
    return { ok: false, httpStatus: 400, code: "SHIPWAY_CANCEL_FAILED", error: `Shipway could not cancel this shipment: ${shipwayCancel.message}` };
  }
  const { count } = await prisma.order.updateMany({
    where: { id: order.id, status: { in: CANCELLABLE_STATUSES } },
    data: { status: OrderStatus.CANCELLED },
  });
  if (count === 0) {
    return { ok: false, httpStatus: 409, code: "STATUS_CHANGED", error: "Order status just changed. Please refresh and try again." };
  }
  const items = order.items ?? (await prisma.orderItem.findMany({ where: { orderId: order.id } }));
  for (const it of items) {
    await prisma.product.update({ where: { id: it.productId }, data: { stockQty: { increment: it.quantity } } }).catch(() => {});
  }

  let refundPending = false;
  try {
    await settleOrderCancellation(order, reason);
  } catch (err: any) {
    refundPending = true;
    console.error(`[cancelOrderBySeller] Refund pending for #${order.orderNumber}: ${err.message}`);
  }

  if (order.userId) {
    await notifyOrderMilestone({ userId: order.userId, orderId: order.id, orderNo: order.orderNumber, kind: "CANCELLED" });
  }

  const strikes = await applySellerStrike(order.sellerId, order.orderNumber, "Seller cancelled a paid order");

  if (refundPending) {
    return { ok: false, httpStatus: 502, code: "CANCEL_REFUND_PENDING", error: "Order is cancelled, but the buyer refund could not be completed yet. Retry from the order page." };
  }
  const updated = await prisma.order.findUnique({ where: { id: order.id } });
  return { ok: true, order: updated, strikes };
}

export const cancelUserOrder = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required to cancel an order" });
    return;
  }

  const reasonId = String(req.body?.reason || "").trim();
  const reasonLabel = CANCEL_REASONS[reasonId] || (reasonId ? reasonId.slice(0, 120) : "Not specified");

  const order = await prisma.order.findFirst({
    where: { OR: [{ id }, { orderNumber: id }], userId },
    include: { items: true },
  });

  if (!order) {
    res.status(404).json({ success: false, error: "Order not found" });
    return;
  }

  if (order.isReplacement) {
    res.status(400).json({ success: false, code: "REPLACEMENT_NOT_CANCELLABLE", error: "A free replacement can't be cancelled. Contact support if you no longer need it." });
    return;
  }

  const alreadyCancelled = order.status === OrderStatus.CANCELLED;

  if (!alreadyCancelled) {
    // Dispatched = the parcel has left the seller (SHIPPED) or a later state.
    if (!CANCELLABLE_STATUSES.includes(order.status)) {
      res.status(400).json({
        success: false,
        code: "ORDER_ALREADY_DISPATCHED",
        error:
          order.status === OrderStatus.SHIPPED
            ? "This order has already been dispatched and can no longer be cancelled. You can refuse delivery at the doorstep, or request a return within 7 days of delivery."
            : `Order cannot be cancelled in status ${order.status}`,
      });
      return;
    }

    // CI Points were redeemed early while this order was protected → cancellation locked.
    if (order.rewardLockedAt) {
      res.status(403).json({ success: false, ...REWARD_LOCKED_ERROR });
      return;
    }

    // Packed orders are booked with the courier: cancel in Shipway first. If Shipway refuses,
    // the parcel has effectively been dispatched and the buyer can't cancel any more.
    const shipwayCancel = await cancelInShipwayIfBooked(order);
    if (!shipwayCancel.ok) {
      console.warn(`[cancelUserOrder] Shipway refused cancel for #${order.orderNumber}: ${shipwayCancel.message}`);
      res.status(400).json({
        success: false,
        code: "ORDER_ALREADY_DISPATCHED",
        error: "This order has already been handed to the courier and can no longer be cancelled. You can refuse the delivery at your doorstep, or request a return within 7 days of delivery.",
      });
      return;
    }

    // Atomic transition: a concurrent dispatch or double-tap can't both win.
    // rewardLockedAt: null closes the race with a concurrent withdrawal that locks the order (flag 74).
    const { count } = await prisma.order.updateMany({
      where: { id: order.id, status: { in: CANCELLABLE_STATUSES }, rewardLockedAt: null },
      data: { status: OrderStatus.CANCELLED },
    });
    if (count === 0) {
      const now = await prisma.order.findUnique({ where: { id: order.id }, select: { rewardLockedAt: true } });
      if (now?.rewardLockedAt) {
        res.status(403).json({ success: false, ...REWARD_LOCKED_ERROR });
        return;
      }
      res.status(409).json({ success: false, error: "Order status just changed (it may have been dispatched). Please refresh and try again." });
      return;
    }
    // Restore stock exactly once: only the request that won the transition does it.
    for (const it of order.items || []) {
      await prisma.product
        .update({ where: { id: it.productId }, data: { stockQty: { increment: it.quantity } } })
        .catch(() => {});
    }
  }
  // If it was already CANCELLED we still re-run the idempotent refund steps, so a partial failure heals.

  let result;
  try {
    result = await settleOrderCancellation(order, reasonLabel);
  } catch (err: any) {
    console.error(`[cancelUserOrder] Refund step failed for #${order.orderNumber}: ${err.message}`);
    // The order stays CANCELLED; calling this endpoint again retries the remaining steps safely.
    res.status(502).json({
      success: false,
      code: "CANCEL_REFUND_PENDING",
      error: "Your order is cancelled, but the refund could not be completed yet. Please try again in a moment.",
    });
    return;
  }

  if (!alreadyCancelled) {
    // Tell the seller not to pack / hand over the parcel.
    await prisma.notification
      .create({
        data: {
          sellerId: order.sellerId,
          type: NotificationType.ORDER,
          title: `Order Cancelled by Buyer: #${order.orderNumber}`,
          body: `Buyer cancelled before dispatch (${reasonLabel}). Do NOT ship this order.${order.status === OrderStatus.PACKED ? " The shipment has been cancelled in Shipway." : ""}`,
          metadata: { orderNumber: order.orderNumber, reason: reasonLabel, shipwayOrderId: order.shipwayOrderId },
        },
      })
      .catch(() => {});

    await notifyOrderMilestone({ userId, orderId: order.id, orderNo: order.orderNumber, kind: "CANCELLED" });
  }

  const updated = await prisma.order.findUnique({ where: { id: order.id } });
  res.status(200).json({
    success: true,
    message: "Order cancelled successfully",
    order: updated,
    refund: {
      pointsRestored: result.pointsRestored,
      cashbackRestored: result.cashbackRestored,
      earnedPointsReversed: result.rewardsReversed.pointsReversed,
      earnedCashbackReversed: result.rewardsReversed.cashbackReversed,
      cashRefunded: result.cashRefunded,
      cashRefundId: result.cashRefundId,
    },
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
    templateKey: "ORDER_ADDRESS_CHANGED",
    vars: { plural: orders.length > 1 ? "s" : "", city: a.city, pincode: a.pincode },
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
