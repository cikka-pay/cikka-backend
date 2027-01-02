import { sellerWantsWhatsapp } from "../services/sellerChannels.service";
import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { prisma } from "../config/prisma";
import { bookReversePickup as bookReturnPickup, ReversePickupError } from "../services/reversePickup.service";
import { Prisma, ReturnStatus, NotificationType, OrderStatus } from "../generated/prisma/client";
import { shipwayService, inferIndianStateFromPincode } from "../services/shipway.service";
import { razorpayRouteService } from "../services/razorpayRoute.service";
import { razorpayService } from "../services/razorpay.service";
import { metaWhatsAppService } from "../services/meta-whatsapp.service";
import { finalizeReturnRefund, SettlementMissingError } from "../services/orderSettlement.service";
import { issueRefundOnce, reverseTransferOnce } from "../services/refundClaim.service";
import { availableReturnQty, exchangeDeltaPaise, isOrderFullyReturned, planItemReturn, toPaise } from "../services/returnMath";
import { getMallCashbackUsedForOrder } from "../services/mallCashback.service";
import { buildItemFlags, evaluateDamageClaimEligibility, evaluateExchangeEligibility, evaluateReturnEligibility, MAX_EXCHANGES_PER_ORDER } from "../services/returnEligibility.service";
import { createUserNotificationSafely } from "../utils/userNotifications";
import { notifyOrderMilestone } from "../services/notificationTriggers.service";
import { createReplacementOrder, isDamageReason, isValidResolution, validateDamagePhotos, DAMAGE_SLA_HOURS } from "../services/damageClaim.service";

export const listReturns = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;

  const { page = "1", limit = "100", status } = req.query as any;

  const pageNum = parseInt(page, 10) || 1;
  const limitNum = parseInt(limit, 10) || 100;
  const skip = (pageNum - 1) * limitNum;

  const where: Prisma.ReturnWhereInput = { order: { sellerId } };

  if (status && status !== "ALL") {
    where.status = status as ReturnStatus;
  }

  const [data, total] = await Promise.all([
    prisma.return.findMany({
      where,
      skip,
      take: limitNum,
      include: {
        order: {
          include: {
            seller: {
              include: { onboarding: true },
            },
          },
        },
        product: true,
        replacementOrder: { select: { id: true, orderNumber: true, status: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.return.count({ where }),
  ]);

  const sanitizedData = data.map((ret) => {
    return {
      ...ret,
      reverseAwb: (ret as any).reverseAwb || null,
    };
  });

  res.json({
    data: sanitizedData,
    meta: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum),
    },
  });
});

/** Return statuses that count as an open / active (non-exchange) return of an order. */
export const ACTIVE_RETURN_STATUSES: ReturnStatus[] = [ReturnStatus.REQUESTED, ReturnStatus.APPROVED, ReturnStatus.REFUNDED];
const SELLER_RETURN_SLA_HOURS = 48;

/**
 * Seller transitions: REQUESTED -> APPROVED | REJECTED, APPROVED -> REFUNDED. Same status = idempotent re-run:
 * APPROVED -> APPROVED is a pure no-op; REFUNDED -> REFUNDED re-runs the (idempotent) settlement so a failed refund can be retried.
 * Refund + reward clawback + transfer reversal happen when the returned parcel is RECEIVED (Shipway reverse-shipment
 * delivered webhook, or the seller marking REFUNDED), not at approval (flag 13 of the returns audit).
 */
const RETURN_TRANSITIONS: Record<string, string[]> = {
  REQUESTED: ["APPROVED", "REJECTED"],
  APPROVED: ["APPROVED", "REFUNDED"],
  REFUNDED: ["REFUNDED"],
  REJECTED: ["REJECTED"],
};

/** Units of an order line that are in an open (REQUESTED) return. APPROVED ones are already in returnedQty. */
async function openReturnQty(db: any, orderId: string, item: { id: string; productId: string }) {
  const rows = await db.return.findMany({
    where: { orderId, isExchange: false, status: ReturnStatus.REQUESTED },
    select: { quantity: true, orderItemId: true, productId: true },
  });
  return rows
    .filter((r: any) => (r.orderItemId ? r.orderItemId === item.id : r.productId === item.productId))
    .reduce((s: number, r: any) => s + (r.quantity || 1), 0);
}

/** Pick the order line for {productId, variantId}. Errors are returned as {error} (never a silent "first item"). */
function pickOrderItem(items: any[], productId?: string, variantId?: string): { item?: any; code?: string; error?: string } {
  if (!productId) {
    if (items.length === 1) return { item: items[0] };
    return { code: "PRODUCT_REQUIRED", error: "productId is required for an order with several items." };
  }
  const matches = items.filter((i) => i.productId === productId);
  if (matches.length === 0) return { code: "NO_PRODUCT", error: "That product is not part of this order." };
  if (variantId) {
    const v = matches.find((i) => (i.variantId ?? null) === variantId);
    return v ? { item: v } : { code: "NO_PRODUCT", error: "That variant is not part of this order." };
  }
  if (matches.length > 1) return { code: "VARIANT_REQUIRED", error: "This product was ordered in several variants; send variantId." };
  return { item: matches[0] };
}

/**
 * Approval of a REQUESTED return (seller click OR damage-claim auto-approval): books the free Shipway reverse pickup
 * (only once; a booking failure leaves the return REQUESTED), then applies the returned units atomically.
 * REPLACEMENT damage claims additionally create the free replacement order (and never refund).
 */
export async function approveReturnCore(
  ret: any,
  sellerId: string
): Promise<{ ok: true; reverseDetails: any; replacementOrder?: any; replacementError?: string } | { ok: false; http: number; code: string; error: string }> {
  const id: string = ret.id;
  const isReplacement = ret.isDamageClaim === true && ret.resolution === "REPLACEMENT";
  if (isReplacement) {
    const prod = await prisma.product.findUnique({ where: { id: ret.productId }, select: { stockQty: true } });
    if (!prod || (prod.stockQty ?? 0) < (ret.quantity || 1)) {
      return { ok: false, http: 409, code: "REPLACEMENT_OUT_OF_STOCK", error: "The replacement item is out of stock. Restock it or offer the buyer a refund." };
    }
  }
  let reverseDetails: any = null;
  // 1. Book the reverse pickup with Shipway (only once). If booking fails the return is NOT approved.
  if (!ret.reverseAwb && !ret.reverseShipwayOrderId) {
    try {
      reverseDetails = await bookReturnPickup(ret, ret.order, ret.isDamageClaim ? { refundAmount: Number(ret.lineTotal ?? ret.refundAmount ?? 0) } : undefined);
    } catch (err: any) {
      return { ok: false, http: err instanceof ReversePickupError ? 400 : 502, code: "REVERSE_PICKUP_FAILED", error: err.message || "Could not book the return pickup." };
    }
    await prisma.notification.create({
      data: {
        sellerId,
        type: NotificationType.ORDER,
        title: `Reverse Pickup Booked: #${ret.order.orderNumber}`,
        body: `Return approved. ${reverseDetails.courier ? `Courier ${reverseDetails.courier}. ` : ""}${
          reverseDetails.reverseAwb ? `Reverse AWB: ${reverseDetails.reverseAwb}` : "Tracking number will be assigned shortly."
        }`,
        metadata: { returnId: ret.id, orderId: ret.order.id, reverseAwb: reverseDetails.reverseAwb },
      },
    }).catch(() => {});
  }

  // 2. Atomic approval under the order row lock: re-check rewards weren't consumed, apply the returned units
  //    (never beyond the ordered quantity) and mark the order RETURNED only when every unit is back.
  const approval = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${ret.order.id} FOR UPDATE`;
    const fresh = await tx.order.findUniqueOrThrow({ where: { id: ret.order.id }, select: { rewardLockedAt: true, status: true } });
    // A free replacement doesn't touch rewards/money, so a reward-locked order may still get one.
    if (fresh.rewardLockedAt && !isReplacement) return { error: { http: 409, code: "REWARD_LOCKED", message: "This order's rewards were withdrawn; the return can't be approved." } };
    const moved = await tx.return.updateMany({ where: { id, status: ReturnStatus.REQUESTED }, data: { status: ReturnStatus.APPROVED } });
    if (moved.count === 0) return { error: { http: 409, code: "STATUS_CHANGED", message: "Return status just changed. Refresh and retry." } };
    const items = await tx.orderItem.findMany({ where: { orderId: ret.order.id } });
    const item = items.find((i) => i.id === ret.orderItemId) ?? items.find((i) => i.productId === ret.productId);
    if (!item) return { error: { http: 409, code: "NO_PRODUCT", message: "The returned item is no longer part of this order." } };
    const applied = await tx.$executeRaw`
      UPDATE order_items SET "returnedQty" = "returnedQty" + ${ret.quantity}
      WHERE id = ${item.id} AND "returnedQty" + ${ret.quantity} <= quantity`;
    if (applied !== 1) return { error: { http: 409, code: "RETURN_QTY_EXCEEDED", message: "More units than were ordered would be returned." } };
    const after = await tx.orderItem.findMany({ where: { orderId: ret.order.id } });
    const fully = isOrderFullyReturned(after);
    // A replaced order is NOT "returned": the buyer keeps a (replacement) item and nothing is refunded.
    if (fully && !isReplacement) {
      await tx.order.updateMany({ where: { id: ret.order.id, status: { in: [OrderStatus.DELIVERED, OrderStatus.EXCHANGE] } }, data: { status: OrderStatus.RETURNED } });
    }
    return { fully };
  });
  if ("error" in approval && approval.error) {
    // The pickup (if just booked) stays; the seller can retry or ops can cancel it.
    return { ok: false, http: approval.error.http, code: approval.error.code, error: approval.error.message };
  }
  if (isReplacement) {
    try {
      const replacementOrder = await createReplacementOrder(id);
      return { ok: true, reverseDetails, replacementOrder };
    } catch (err: any) {
      // Approved + pickup booked, replacement missing: the SLA cron retries creation (see return-seller-sla.cron).
      console.error(`[Replacement][ALERT] return ${id}: replacement order not created: ${err?.message}`);
      return { ok: true, reverseDetails, replacementError: err?.message || "replacement failed" };
    }
  }
  return { ok: true, reverseDetails };
}

export const updateReturnStatus = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const sellerId = req.seller!.id;
  const status = String(req.body.status || "").toUpperCase();

  if (!["APPROVED", "REJECTED", "REFUNDED"].includes(status)) {
    res.status(400).json({ error: `Unsupported return status "${status}"`, code: "INVALID_RETURN_STATUS" });
    return;
  }

  const ret = await prisma.return.findFirst({
    where: { id, order: { sellerId } },
    include: {
      order: {
        include: {
          seller: { include: { onboarding: true } },
        },
      },
      product: true,
    },
  });

  if (!ret) {
    res.status(404).json({ error: "Return not found" });
    return;
  }
  if (ret.isExchange) {
    if (status === "APPROVED") {
      const result = await approveExchangeRequest(id, sellerId);
      if (!result.ok) {
        res.status(result.statusCode || 409).json({ error: result.error, code: result.code });
        return;
      }
      res.json({
        ...result.data,
        reverseDetails: result.reverseDetails ?? null,
        settlement: null,
        routingSummary: result.routing?.routingSummary ?? null,
        noop: result.noop ?? false,
      });
      return;
    }
    if (status === "REJECTED") {
      const result = await declineExchangeRequest(id, sellerId);
      if (!result.ok) {
        res.status(result.statusCode || 409).json({ error: result.error, code: result.code });
        return;
      }
      res.json({ ...result.data, reverseDetails: null, settlement: null, noop: result.noop ?? false });
      return;
    }
    res.status(400).json({ error: "Exchanges can only be APPROVED or REJECTED.", code: "INVALID_EXCHANGE_TRANSITION" });
    return;
  }
  if (!(RETURN_TRANSITIONS[ret.status] || []).includes(status)) {
    res.status(409).json({
      error: `A ${ret.status} return can't move to ${status}.`,
      code: "INVALID_RETURN_TRANSITION",
    });
    return;
  }
  if ((ret.order as any).isPointsRedemption) {
    res.status(400).json({ error: "C-Cart orders can't be returned.", code: "C_CART_NO_RETURN" });
    return;
  }

  if (status === "REFUNDED" && ret.isDamageClaim && ret.resolution === "REPLACEMENT") {
    res.status(409).json({ error: "This claim was resolved with a free replacement, so there is nothing to refund.", code: "REPLACEMENT_NO_REFUND" });
    return;
  }

  // APPROVED -> APPROVED: nothing left to do (pickup already booked, units already applied). Pure no-op.
  if (ret.status === ReturnStatus.APPROVED && status === "APPROVED") {
    // A replacement claim approved earlier whose replacement order failed to create: retry it (idempotent).
    if (ret.isDamageClaim && ret.resolution === "REPLACEMENT" && !ret.replacementOrderId) {
      await createReplacementOrder(id).catch((e: any) => console.error(`[Replacement][ALERT] retry for return ${id}: ${e?.message}`));
    }
    const current = await prisma.return.findUniqueOrThrow({ where: { id }, include: { order: true, product: true } });
    res.json({ ...current, reverseDetails: null, settlement: null, noop: true });
    return;
  }

  let reverseDetails: any = null;

  if (ret.status === ReturnStatus.REQUESTED && status === "APPROVED") {
    const approved = await approveReturnCore(ret, sellerId);
    if (!approved.ok) {
      res.status(approved.http).json({ success: false, code: approved.code, error: approved.error });
      return;
    }
    reverseDetails = approved.reverseDetails;
  } else if (status === "REJECTED") {
    const moved = await prisma.return.updateMany({ where: { id, status: ret.status }, data: { status: ReturnStatus.REJECTED } });
    if (moved.count === 0) {
      res.status(409).json({ error: "Return status just changed. Refresh and retry.", code: "STATUS_CHANGED" });
      return;
    }
  }

  // 3. Parcel received (seller marks REFUNDED, or the reverse-shipment delivered webhook): refund the REAL cash of the
  //    returned item, cashback share -> Main, proportional reward clawback and seller transfer reversal. All keyed on the return id.
  let settlementResult: any = null;
  if (status === "REFUNDED") {
    try {
      settlementResult = await finalizeReturnRefund(id);
      if (settlementResult && (settlementResult.cashRefunded > 0 || settlementResult.transferReversed) && !settlementResult.alreadyReversed) {
        await prisma.notification.create({
          data: {
            sellerId,
            type: NotificationType.SETTLEMENT,
            title: `Payout Clawback Reversal: Order #${ret.order.orderNumber}`,
            body: `Return received. ${settlementResult.transferReversed ? "The returned item's share of the held payout was reversed" : "Refund processed"}${settlementResult.cashRefunded > 0 ? ` and ₹${settlementResult.cashRefunded} was refunded to the customer` : ""}.`,
            metadata: { returnId: ret.id, orderId: ret.order.id, amount: settlementResult.cashRefunded },
          },
        }).catch(() => {});
      }
    } catch (err: any) {
      console.error(`[Return Refund][ALERT] return ${ret.id} #${ret.order.orderNumber}: ${err.message}`);
      const code = err?.code === "SETTLEMENT_MISSING" ? "RETURN_SETTLEMENT_MISSING" : "RETURN_REFUND_PENDING";
      res.status(502).json({
        success: false,
        code,
        error:
          code === "RETURN_SETTLEMENT_MISSING"
            ? "No payment settlement exists for this order, so the refund can't be issued automatically. Support has been alerted."
            : "The return is received, but the refund could not be completed yet. Retry the same action; it is safe to repeat.",
      });
      return;
    }
  }

  const updatedReturn = await prisma.return.findUniqueOrThrow({
    where: { id },
    include: { order: true, product: true },
  });

  if (updatedReturn.order?.userId && ret.status !== status) {
    const returnStatusMsgs: Record<string, { title: string; body: string }> = {
      APPROVED: {
        title: `Return Approved · #${updatedReturn.order.orderNumber}`,
        body: `Your return for ${updatedReturn.product?.name || "your item"} is approved. Reverse pickup is being scheduled; your refund is released once the seller receives the item.`,
      },
      REJECTED: {
        title: `Return Update · #${updatedReturn.order.orderNumber}`,
        body: `Your return request for ${updatedReturn.product?.name || "your item"} could not be approved.`,
      },
      REFUNDED: {
        title: `Refund Processed · #${updatedReturn.order.orderNumber}`,
        body: `₹${Number(updatedReturn.refundAmount).toLocaleString("en-IN")} refund has been initiated to your original payment method.`,
      },
    };
    const msg = returnStatusMsgs[String(status).toUpperCase()];
    const retKind = ({ APPROVED: "RETURN_APPROVED", REJECTED: "RETURN_DECLINED" } as Record<string, any>)[String(status).toUpperCase()];
    if (updatedReturn.isDamageClaim && status === "APPROVED") {
      await notifyDamageClaimApproved(updatedReturn, updatedReturn.order);
    } else if (retKind) {
      await notifyOrderMilestone({ userId: updatedReturn.order.userId, orderId: updatedReturn.order.id, orderNo: updatedReturn.order.orderNumber, kind: retKind, reason: String(req.body?.reason || req.body?.rejectionReason || req.body?.sellerNote || "it is not eligible under the return policy"), dedupeSuffix: updatedReturn.id });
    } else if (msg) {
      await createUserNotificationSafely({
        userId: updatedReturn.order.userId,
        category: "orders",
        templateKey: `RETURN_${String(status).toUpperCase()}`,
        vars: {
          orderNumber: updatedReturn.order.orderNumber,
          product: updatedReturn.product?.name || "your item",
          amount: Number(updatedReturn.refundAmount).toLocaleString("en-IN"),
        },
        title: msg.title,
        body: msg.body,
        screen: "orders",
        params: {
          highlightOrderId: updatedReturn.order.id,
          orderNumber: updatedReturn.order.orderNumber,
        },
        actionLabel: "Track Order",
        metadata: {
          type: "RETURN_UPDATE",
          orderId: updatedReturn.order.id,
          orderNumber: updatedReturn.order.orderNumber,
          returnId: updatedReturn.id,
          status: String(status),
        },
      });
    }
  }

  res.json({
    ...updatedReturn,
    reverseDetails,
    settlement: settlementResult,
  });
});

/** Buyer message once a damage claim is approved: free pickup + what happens next. */
async function notifyDamageClaimApproved(ret: any, order: { id: string; orderNumber: string; userId: string | null }) {
  if (!order.userId) return;
  const replacement = ret.resolution === "REPLACEMENT";
  await createUserNotificationSafely({
    userId: order.userId,
    category: "orders",
    title: `Claim approved · #${order.orderNumber}`,
    body: replacement
      ? `Your damage claim for ${ret.product?.name || "your item"} is approved. We'll collect the damaged item at no cost to you and your free replacement will be dispatched within ${DAMAGE_SLA_HOURS} hours.`
      : `Your damage claim for ${ret.product?.name || "your item"} is approved. We'll collect the damaged item at no cost to you; your full refund is released once we receive it.`,
    screen: "orders",
    params: { highlightOrderId: order.id, orderNumber: order.orderNumber },
    actionLabel: "Track Order",
    metadata: { type: "DAMAGE_CLAIM_APPROVED", orderId: order.id, orderNumber: order.orderNumber, returnId: ret.id, resolution: ret.resolution },
  });
}

/**
 * Post-create flow of a damage claim: tell the seller (photos + 4h deadline), then auto-approve through the existing
 * approval path (free reverse pickup). If the pickup can't be booked the claim stays REQUESTED (cron escalates) and the
 * buyer is told honestly that it is NOT approved yet.
 */
async function handleDamageClaimCreated(ret: any, order: any, authUserId: string, res: Response) {
  const resolutionLabel = ret.resolution === "REPLACEMENT" ? "free replacement" : "full refund";
  await prisma.notification.create({
    data: {
      sellerId: order.sellerId,
      type: NotificationType.ORDER,
      title: `Damaged item claim (${DAMAGE_SLA_HOURS}h): #${order.orderNumber}`,
      body: `Customer reported ${ret.quantity} x ${ret.product?.name || "item"} as damaged/defective and chose a ${resolutionLabel}. Photos attached. Cikka books the free pickup${ret.resolution === "REPLACEMENT" ? ` and the replacement must be dispatched within ${DAMAGE_SLA_HOURS} hours` : ""}.`,
      metadata: { returnId: ret.id, orderId: order.id, orderNumber: order.orderNumber, deliveredReturn: true, damageClaim: true, resolution: ret.resolution, evidencePhotos: ret.evidencePhotos, slaDueAt: ret.slaDueAt },
    },
  }).catch(() => {});

  const approved = await approveReturnCore({ ...ret, order }, order.sellerId).catch((e: any) => ({ ok: false as const, http: 500, code: "AUTO_APPROVE_ERROR", error: e?.message || "error" }));
  const autoApproved = approved.ok === true;
  if (!autoApproved) console.warn(`[DamageClaim] auto-approval failed for return ${ret.id}: ${(approved as any).code} ${(approved as any).error}`);

  // Seller WhatsApp: skip when the replacement notification (which sends its own) already went out.
  const replacementSent = autoApproved && ret.resolution === "REPLACEMENT" && (approved as any).replacementOrder;
  if (!replacementSent) {
    try {
      const sellerPhone = order.seller?.phone || (order.seller?.onboarding as any)?.signatoryMobile;
      if (sellerPhone && (await sellerWantsWhatsapp(order.sellerId))) {
        const wa = await metaWhatsAppService.sendReturnRequestAlert({
          sellerPhone, sellerName: order.seller?.businessName || undefined, orderNumber: order.orderNumber,
          productName: ret.product?.name || "Product", reason: `DAMAGED/DEFECTIVE - customer chose ${resolutionLabel.toUpperCase()} (photos in dashboard)`, slaHours: DAMAGE_SLA_HOURS,
        });
        if (wa.success && wa.messageId) await prisma.return.update({ where: { id: ret.id }, data: { sellerWhatsappMessageId: wa.messageId } }).catch(() => {});
      }
    } catch (waErr: any) {
      console.warn(`[DamageClaim] WhatsApp to seller errored for return ${ret.id}: ${waErr?.message}`);
    }
  }

  const current = await prisma.return.findUniqueOrThrow({
    where: { id: ret.id },
    include: { order: true, product: true, replacementOrder: { select: { id: true, orderNumber: true, status: true } } },
  });
  if (autoApproved) {
    await notifyDamageClaimApproved(current, order);
  } else {
    await createUserNotificationSafely({
      userId: authUserId,
      category: "orders",
      title: `Claim received · #${order.orderNumber}`,
      body: `We received your damage claim for ${ret.product?.name || "your item"}. We're arranging the free pickup and will update you within ${DAMAGE_SLA_HOURS} hours.`,
      screen: "orders",
      params: { highlightOrderId: order.id, orderNumber: order.orderNumber },
      actionLabel: "Track Order",
      metadata: { type: "DAMAGE_CLAIM_RECEIVED", orderId: order.id, orderNumber: order.orderNumber, returnId: ret.id },
    });
  }

  res.status(201).json({
    success: true,
    inTransit: false,
    autoApproved,
    isDamageClaim: true,
    resolution: current.resolution,
    slaDueAt: current.slaDueAt,
    message: autoApproved
      ? ret.resolution === "REPLACEMENT"
        ? `Claim approved. We'll collect the damaged item for free and dispatch your replacement within ${DAMAGE_SLA_HOURS} hours.`
        : "Claim approved. We'll collect the damaged item for free and refund you in full once we receive it."
      : `Claim received. We couldn't complete the automatic approval yet (it is not approved yet) - our team will update you within ${DAMAGE_SLA_HOURS} hours.`,
    data: current,
  });
}

export const createReturn = asyncHandler(async (req: Request, res: Response) => {
  // refundAmount from the client is deliberately ignored: the refund is always computed server-side.
  const { orderId, orderNumber, productId, variantId, reason } = req.body;
  const authUserId = (req as any).user?.id;
  // Damaged / defective claim: photos + resolution are mandatory and validated BEFORE anything is written.
  const isDamage = isDamageReason(reason);
  let damagePhotos: string[] = [];
  const resolution: "REPLACEMENT" | "REFUND" = isDamage ? (req.body.resolution as any) : "REFUND";
  if (isDamage) {
    const photoCheck = validateDamagePhotos(req.body.photos);
    if (!photoCheck.ok) {
      res.status(photoCheck.httpStatus).json({ success: false, code: photoCheck.code, error: photoCheck.error });
      return;
    }
    damagePhotos = photoCheck.photos;
    if (!isValidResolution(req.body.resolution)) {
      res.status(400).json({ success: false, code: "INVALID_RESOLUTION", error: "Choose REPLACEMENT or REFUND." });
      return;
    }
  }

  if (!authUserId) {
    res.status(401).json({ error: "Authentication required", code: "AUTH_REQUIRED" });
    return;
  }
  if (!orderId && !orderNumber) {
    res.status(400).json({ error: "orderId or orderNumber is required to initiate a return", code: "ORDER_REQUIRED" });
    return;
  }

  const order = await prisma.order.findUnique({
    where: orderId ? { id: String(orderId) } : { orderNumber: String(orderNumber) },
    include: { items: { include: { product: true } }, seller: { include: { onboarding: true } }, user: true },
  });

  // Same answer for "not found" and "not yours": don't reveal other users' orders.
  if (!order || order.userId !== authUserId) {
    res.status(404).json({ error: "Order not found to initiate return", code: "ORDER_NOT_FOUND" });
    return;
  }

  // The product being returned must be one of this order's lines. No catalog fallback, no silent "first item".
  const picked = pickOrderItem(order.items, productId ? String(productId) : undefined, variantId ? String(variantId) : undefined);
  if (!picked.item) {
    res.status(400).json({ error: picked.error, code: picked.code });
    return;
  }
  const item = picked.item;
  const cashbackUsedPaise = toPaise(await getMallCashbackUsedForOrder(order.orderNumber));

  // Duplicate guard + creation under a row lock on the order, so two taps can't both create a return.
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id} FOR UPDATE`;
    const fresh = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { status: true, deliveredAt: true, rewardLockedAt: true, isPointsRedemption: true, isReplacement: true },
    });
    const freshItem = await tx.orderItem.findUniqueOrThrow({ where: { id: item.id } });
    const openQty = await openReturnQty(tx, order.id, item);
    const avail = availableReturnQty(freshItem, openQty);
    // Default quantity = everything still returnable on this line.
    const quantity = req.body.quantity === undefined || req.body.quantity === null ? Math.max(1, avail) : Number(req.body.quantity);
    const itemState = { quantity: freshItem.quantity, returnedQty: freshItem.returnedQty, openQty };
    const elig = isDamage
      ? evaluateDamageClaimEligibility({ ...fresh, items: [{ product: item.product }] }, { item: itemState, quantity, resolution })
      : evaluateReturnEligibility({ ...fresh, items: [{ product: item.product }] }, { item: itemState, quantity });
    if (!elig.ok) return { elig };

    const lineTotalPaise = toPaise(freshItem.unitPrice) * quantity;
    const allItems = await tx.orderItem.findMany({ where: { orderId: order.id } });
    const siblings = await tx.return.findMany({ where: { orderId: order.id, isExchange: false, status: { in: [ReturnStatus.REQUESTED, ReturnStatus.APPROVED, ReturnStatus.REFUNDED] } } });
    const subtotal = allItems.reduce((s, i) => s + toPaise(i.unitPrice) * i.quantity, 0);
    const before = siblings.reduce((s, r) => s + toPaise(r.lineTotal), 0);
    const cbBefore = siblings.reduce((s, r) => s + toPaise(r.cashbackRestored), 0);
    let estimate = 0;
    try {
      const p = planItemReturn({
        orderTotalPaise: toPaise(order.totalAmount), itemsSubtotalPaise: subtotal, cashbackUsedPaise,
        lineTotalPaise, returnedValueBeforePaise: before, cashbackRestoredBeforePaise: cbBefore,
      });
      estimate = (p.originalRefundPaise + p.deltaRefundPaise) / 100;
    } catch {
      return { elig: { ok: false as const, httpStatus: 409, code: "RETURN_QTY_EXCEEDED", error: "That quantity can't be returned." } };
    }
    const created = await tx.return.create({
      data: {
        orderId: order.id,
        productId: item.productId,
        orderItemId: item.id,
        variantId: item.variantId ?? null,
        quantity,
        lineTotal: lineTotalPaise / 100,
        reason: reason ? String(reason).slice(0, 500) : "Product return requested after delivery",
        // A replacement claim refunds nothing (the buyer gets a free replacement instead).
        refundAmount: isDamage && resolution === "REPLACEMENT" ? 0 : estimate,
        status: ReturnStatus.REQUESTED,
        ...(isDamage && {
          isDamageClaim: true,
          resolution,
          evidencePhotos: damagePhotos,
          slaDueAt: new Date(Date.now() + DAMAGE_SLA_HOURS * 3_600_000),
        }),
      },
      include: { order: true, product: true },
    });
    return { elig, created };
  });

  if (!outcome.elig.ok) {
    res.status(outcome.elig.httpStatus).json({ success: false, code: outcome.elig.code, error: outcome.elig.error });
    return;
  }
  const ret = outcome.created!;

  if (isDamage) {
    await handleDamageClaimCreated(ret, order, authUserId, res);
    return;
  }

  // Seller Dashboard notification
  await prisma.notification.create({
    data: {
      sellerId: order.sellerId,
      type: NotificationType.ORDER,
      title: `Return Requested (Approval Required): #${order.orderNumber}`,
      body: `Customer requested return of ${ret.quantity} x ${ret.product?.name || "delivered item"}. Reason: ${ret.reason}. Please approve or reject within ${SELLER_RETURN_SLA_HOURS} hours in your Seller Dashboard.`,
      metadata: {
        returnId: ret.id,
        orderId: order.id,
        orderNumber: order.orderNumber,
        deliveredReturn: true,
      },
    },
  }).catch(() => {});

  // WhatsApp template to the seller (fails soft: the dashboard notification and SLA cron still cover it)
  try {
    const sellerPhone = order.seller?.phone || (order.seller?.onboarding as any)?.signatoryMobile;
    if (sellerPhone && (await sellerWantsWhatsapp(order.sellerId))) {
      const wa = await metaWhatsAppService.sendReturnRequestAlert({
        sellerPhone,
        sellerName: order.seller?.businessName || undefined,
        orderNumber: order.orderNumber,
        productName: ret.product?.name || "Product",
        reason: ret.reason || "",
        slaHours: SELLER_RETURN_SLA_HOURS,
      });
      if (wa.success && wa.messageId) {
        await prisma.return.update({ where: { id: ret.id }, data: { sellerWhatsappMessageId: wa.messageId } }).catch(() => {});
      } else if (!wa.success) {
        console.warn(`[Return] WhatsApp to seller failed for return ${ret.id}: ${wa.error}`);
      }
    } else {
      console.warn(`[Return] No seller phone on file for return ${ret.id}; WhatsApp skipped.`);
    }
  } catch (waErr: any) {
    console.warn(`[Return] WhatsApp to seller errored for return ${ret.id}: ${waErr?.message}`);
  }

  await createUserNotificationSafely({
    userId: authUserId,
    category: "orders",
    templateKey: "RETURN_REQUESTED",
    vars: { orderNumber: order.orderNumber, product: ret.product?.name || "your item", hours: SELLER_RETURN_SLA_HOURS },
    title: `Return Requested · #${order.orderNumber}`,
    body: `We received your return request for ${ret.product?.name || "your item"}. The seller will respond within ${SELLER_RETURN_SLA_HOURS} hours.`,
    screen: "orders",
    params: { highlightOrderId: order.id, orderNumber: order.orderNumber },
    actionLabel: "Track Order",
    metadata: { type: "RETURN_REQUESTED", orderId: order.id, orderNumber: order.orderNumber, returnId: ret.id },
  });

  res.status(201).json({
    success: true,
    inTransit: false,
    autoApproved: false,
    message: "Return request submitted successfully. Awaiting seller review and approval.",
    data: ret,
  });
});

/**
 * Settlement routing of an approved exchange (seller notifications, payout hold / cross-seller shift).
 * Runs once per exchange (caller claims `exchangeRoutedAt`). `delta` is in rupees, signed, for the exchanged line.
 */
async function routeExchange(ctx: {
  order: any; ret: any; newProduct: any; oldPrice: number; newPrice: number; delta: number; isSameSeller: boolean;
  reverseDetails: any; itemsSubtotalPaise: number; lineValuePaise: number;
}) {
  const { order, ret, newProduct, oldPrice, newPrice, delta, isSameSeller, reverseDetails, itemsSubtotalPaise, lineValuePaise } = ctx;
  // 3. Locate THIS order's settlement on hold (never another order's)
  const settlement = await prisma.settlement.findFirst({
    where: {
      transferStatus: "ON_HOLD",
      razorpayTransferId: { not: null },
      OR: [{ orderId: order.id }, { orderNumber: order.orderNumber }],
    },
    orderBy: { createdAt: "desc" },
  });

  let clawbackResult: any = null;
  let routingSummary: any = null;

  // =========================================================================
  // BRANCH A: SAME SELLER EXCHANGE
  // =========================================================================
  if (isSameSeller) {
    const extendedHold = new Date(Date.now() + 7 * 86400000);

    if (delta > 0) {
      // UPGRADE: User must pay extra delta
      routingSummary = {
        type: "SAME_SELLER_UPGRADE",
        oldPrice,
        newPrice,
        customerDifferenceDue: delta,
        action: "CUSTOMER_CHARGED",
        message: `Customer paid the difference of ₹${delta.toFixed(2)}. Extra funds will route to Seller #${order.sellerId}. Payout hold extended by T+7.`,
      };

      if (settlement) {
        await prisma.settlement.update({
          where: { id: settlement.id },
          data: {
            holdUntil: extendedHold,
            payoutDate: extendedHold,
            failureReason: `Exchange upgrade in-progress. Extra ₹${delta.toFixed(2)} to be added upon customer payment.`,
          } as any,
        });
      }
    } else if (delta < 0) {
      // DOWNGRADE: Customer gets instant refund of delta
      // The delta refund was already issued (idempotently) before routing.

      routingSummary = {
        type: "SAME_SELLER_DOWNGRADE",
        oldPrice,
        newPrice,
        customerRefundAmount: Math.abs(delta),
        action: "INSTANT_REFUND_EXECUTED",
        message: `Instant refund of ₹${Math.abs(delta).toFixed(2)} sent to customer. Seller payout reduced and hold extended by T+7.`,
      };

      if (settlement) {
        // The customer already got the difference back, so the seller's held transfer shrinks by the same amount at
        // Razorpay (once per exchange). The DB amount only changes when that reversal really happened, so the two never drift.
        const deltaPaise = Math.round(Math.abs(delta) * 100);
        let reduced = false;
        if (settlement.razorpayTransferId && deltaPaise > 0) {
          const rev = await reverseTransferOnce({
            transferId: settlement.razorpayTransferId,
            amountPaise: deltaPaise,
            reversalKey: `EXCHANGE:${ret.id}:DELTA`,
            orderId: order.id,
            reason: `Exchange downgrade on order #${order.orderNumber}`,
          }).catch((e: any) => ({ success: false, error: e?.message } as any));
          reduced = Boolean(rev.success);
          if (!reduced) {
            console.error(`[Exchange][ALERT] #${order.orderNumber}: customer refunded Rs${Math.abs(delta)} but the seller transfer could not be reduced (${(rev as any).error}). Reconcile manually.`);
          }
        }
        await prisma.settlement.update({
          where: { id: settlement.id },
          data: {
            ...(reduced ? { netPayable: Math.max(0, Number(settlement.netPayable) - Math.abs(delta)) } : {}),
            holdUntil: extendedHold,
            payoutDate: extendedHold,
          } as any,
        });
      }
    } else {
      // SIZE / COLOR EQUAL VALUE SWAP
      routingSummary = {
        type: "SAME_SELLER_EQUAL_SWAP",
        oldPrice,
        newPrice,
        delta: 0,
        action: "HOLD_EXTENDED",
        message: "Size/variant exchange. No price difference. Payout hold extended by T+7 for replacement delivery.",
      };

      if (settlement) {
        await prisma.settlement.update({
          where: { id: settlement.id },
          data: { holdUntil: extendedHold, payoutDate: extendedHold } as any,
        });
      }
    }

    // In-app alert to same seller
    await prisma.notification.create({
      data: {
        sellerId: order.sellerId,
        type: NotificationType.ORDER,
        title: `Exchange Request Auto-Approved: #${order.orderNumber}`,
        body: `Customer requested exchange for ${newProduct.name}. Reverse AWB: ${reverseDetails?.reverseAwb || "Generated"}. Return & replacement shipping fees (₹129.80 total) adjusted from your settlement. Prepare replacement parcel.`,
        metadata: {
          orderNumber: order.orderNumber,
          isExchange: true,
          isSameSeller: true,
          delta,
          shippingAdjusted: 129.80,
        },
      },
    }).catch(() => {});
  }
  // =========================================================================
  // BRANCH B: DIFFERENT SELLER (Cross-Brand Exchange)
  // Shift original payout from Seller A to Seller B; charge overall shipping from Seller B.
  // =========================================================================
  else {
    // 1. Claw back 100% of held payout from Seller A (Old Seller)
    if (settlement?.razorpayTransferId) {
      // Only the exchanged item's share of the held payout moves (not the whole order), once per exchange.
      const netPaise = toPaise(settlement.netPayable);
      const itemShare = itemsSubtotalPaise > 0 ? Math.min(1, lineValuePaise / itemsSubtotalPaise) : 1;
      const wholeOrder = itemShare >= 0.9999;
      clawbackResult = await reverseTransferOnce({
        transferId: settlement.razorpayTransferId,
        amountPaise: Math.max(1, wholeOrder ? netPaise : Math.floor(netPaise * itemShare)),
        reverseAll: wholeOrder,
        reversalKey: `EXCHANGE:${ret.id}:TRANSFER`,
        reason: `Cross-brand exchange from Seller ${order.sellerId} to Seller ${newProduct.sellerId}`,
      });
      if (!clawbackResult.success) throw new Error(`Seller transfer reversal failed: ${clawbackResult.error}`);

      if (wholeOrder) {
        await prisma.settlement.update({
          where: { id: settlement.id },
          data: {
            transferStatus: "REVERSED",
            status: "CANCELLED",
            failureReason: `Exchanged for Product from another brand (Seller #${newProduct.sellerId}). Payout shifted to new seller.`,
          } as any,
        });
      }
    }

    // 2. Alert Old Seller of clawback
    await prisma.notification.create({
      data: {
        sellerId: order.sellerId,
        type: NotificationType.SETTLEMENT,
        title: `Exchange Reversal: Order #${order.orderNumber}`,
        body: `Customer exchanged item for another brand. Original payout was clawed back to escrow. Reverse parcel is en route back to your warehouse.`,
        metadata: {
          orderNumber: order.orderNumber,
          crossBrandExchange: true,
        },
      },
    }).catch(() => {});

    // 3. Overall Shipping Charges (both reverse pickup of old item + forward delivery of replacement item)
    // are charged from the NEW SELLER (Seller B)
    const overallShippingChargedToNewSeller = 129.80; // ₹64.90 reverse + ₹64.90 forward
    const newBase = Number((newPrice / 1.18).toFixed(2));
    const newCommission = Number((newBase * 0.22).toFixed(2));
    const netSellerBPayout = Math.max(0, newPrice - newCommission - overallShippingChargedToNewSeller);

    // Create new settlement record for Seller B with overall shipping deducted
    await prisma.settlement.create({
      data: {
        sellerId: newProduct.sellerId,
        periodStart: new Date(),
        periodEnd: new Date(),
        category: "Cross-Brand Exchange Order",
        grossSales: newPrice,
        basePrice: newBase,
        commissionAmount: newCommission,
        shippingFee: 110, // 55 x 2
        shippingTotal: overallShippingChargedToNewSeller, // 64.90 x 2
        netPayable: netSellerBPayout,
        status: "PENDING",
        transferStatus: "ON_HOLD",
        holdUntil: new Date(Date.now() + 7 * 86400000),
        payoutDate: new Date(Date.now() + 7 * 86400000),
        failureReason: `New sale gained via cross-brand exchange. Overall logistics (₹129.80: reverse pickup of old item + forward replacement) adjusted from new seller.`,
        ledgerBreakdown: {
          originalOrderNumber: order.orderNumber,
          oldSellerId: order.sellerId,
          newSellerId: newProduct.sellerId,
          reverseShippingCharged: 64.90,
          forwardShippingCharged: 64.90,
          totalShippingAdjusted: overallShippingChargedToNewSeller,
          netPayable: netSellerBPayout,
        } as any,
      } as any,
    }).catch((err: any) => {
      console.warn("[Cross-Seller Settlement Notice]:", err.message);
    });

    // 4. Handle delta with customer and new seller setup
    if (delta > 0) {
      routingSummary = {
        type: "CROSS_SELLER_UPGRADE",
        oldSellerId: order.sellerId,
        newSellerId: newProduct.sellerId,
        oldPrice,
        newPrice,
        customerDifferenceDue: delta,
        totalNewSellerPayout: netSellerBPayout,
        overallShippingChargedToNewSeller,
        action: "CHARGE_CUSTOMER_DELTA_AND_TRANSFER_TO_NEW_SELLER",
        message: `Payout reversed from Seller A. Customer charged ₹${delta.toFixed(2)}. Entire ₹${newPrice.toFixed(2)} shifts to Seller B (minus ₹129.80 overall exchange shipping).`,
      };
    } else if (delta < 0) {
      routingSummary = {
        type: "CROSS_SELLER_DOWNGRADE",
        oldSellerId: order.sellerId,
        newSellerId: newProduct.sellerId,
        oldPrice,
        newPrice,
        customerRefundAmount: Math.abs(delta),
        totalNewSellerPayout: netSellerBPayout,
        overallShippingChargedToNewSeller,
        action: "REFUND_DELTA_AND_TRANSFER_LOWER_VALUE_TO_NEW_SELLER",
        message: `Payout reversed from Seller A. Instant refund of ₹${Math.abs(delta).toFixed(2)} sent to customer. New payout of ₹${netSellerBPayout.toFixed(2)} (minus ₹129.80 overall exchange shipping) assigned to Seller B.`,
      };
    } else {
      routingSummary = {
        type: "CROSS_SELLER_EQUAL_SWAP",
        oldSellerId: order.sellerId,
        newSellerId: newProduct.sellerId,
        oldPrice,
        newPrice,
        totalNewSellerPayout: netSellerBPayout,
        overallShippingChargedToNewSeller,
        action: "TRANSFER_ORIGINAL_VALUE_TO_NEW_SELLER",
        message: `Payout reversed from Seller A. ₹${oldPrice.toFixed(2)} shifts to Seller B (minus ₹129.80 overall exchange shipping: net ₹${netSellerBPayout.toFixed(2)}).`,
      };
    }

    // 5. Alert New Seller of incoming exchange order with shipping charge detail
    await prisma.notification.create({
      data: {
        sellerId: newProduct.sellerId,
        type: NotificationType.ORDER,
        title: `New Exchange Order Received: ${newProduct.name}`,
        body: `Customer selected your product in a cross-brand exchange (Order #${order.orderNumber}). Overall exchange shipping (₹129.80: reverse pickup of old item + forward dispatch) adjusted from your settlement. Net payout: ₹${netSellerBPayout.toFixed(2)}.`,
        metadata: {
          orderNumber: order.orderNumber,
          newProductId: newProduct.id,
          newPrice,
          overallShippingCharged: overallShippingChargedToNewSeller,
          netPayout: netSellerBPayout,
        },
      },
    }).catch(() => {});
  }


  return { routingSummary, clawbackResult };
}

/** Replacement unit price: variant price when the variant has one, else the product price. */
function replacementUnitPrice(product: any, variantId?: string | null): { price: number; variantOk: boolean } {
  if (!variantId) return { price: Number(product.price), variantOk: true };
  const v = (product.variants || []).find((x: any) => x.id === variantId);
  if (!v) return { price: Number(product.price), variantOk: false };
  return { price: v.price != null ? Number(v.price) : Number(product.price), variantOk: true };
}

/** Exchange state of an order for the app: slots used / left and the open exchange of an item, if any. */
async function exchangeSummary(orderId: string, exchangeCount: number) {
  const used = Math.min(MAX_EXCHANGES_PER_ORDER, exchangeCount);
  return { exchangesUsed: used, exchangesLeft: Math.max(0, MAX_EXCHANGES_PER_ORDER - used) };
}

/**
 * GET /api/returns/exchange/eligibility?orderId=&productId=[&variantId=][&newProductId=][&newVariantId=]
 * User auth. { eligible, code, reason, exchangesUsed, exchangesLeft, windowEndsAt, priceDelta? }
 */
export const getExchangeEligibility = asyncHandler(async (req: Request, res: Response) => {
  const userId = (req as any).user?.id;
  if (!userId) {
    res.status(401).json({ error: "Authentication required", code: "AUTH_REQUIRED" });
    return;
  }
  const orderId = String(req.query.orderId || "");
  const orderNumber = String(req.query.orderNumber || "");
  if (!orderId && !orderNumber) {
    res.status(400).json({ success: false, error: "orderId is required", code: "ORDER_REQUIRED" });
    return;
  }
  const order = await prisma.order.findUnique({
    where: orderId ? { id: orderId } : { orderNumber },
    include: { items: { include: { product: true } } },
  });
  if (!order || order.userId !== userId) {
    res.status(404).json({ success: false, error: "Order not found", code: "ORDER_NOT_FOUND" });
    return;
  }
  const picked = pickOrderItem(order.items, req.query.productId ? String(req.query.productId) : undefined, req.query.variantId ? String(req.query.variantId) : undefined);
  if (!picked.item) {
    res.status(400).json({ success: false, error: picked.error, code: picked.code });
    return;
  }
  const item = picked.item;
  const elig = evaluateExchangeEligibility({ ...order, items: [{ product: item.product }] });
  const summary = await exchangeSummary(order.id, order.exchangeCount);
  let priceDelta: number | undefined;
  let newItemPrice: number | undefined;
  if (req.query.newProductId) {
    const np = await prisma.product.findUnique({ where: { id: String(req.query.newProductId) }, include: { variants: true } });
    if (np) {
      const { price } = replacementUnitPrice(np, req.query.newVariantId ? String(req.query.newVariantId) : null);
      newItemPrice = price;
      priceDelta = exchangeDeltaPaise(Number(item.unitPrice), price, item.quantity) / 100;
    }
  }
  res.json({
    success: true,
    eligible: elig.ok,
    code: elig.ok ? null : elig.code,
    reason: elig.ok ? null : elig.error,
    ...summary,
    windowEndsAt: elig.ok ? elig.deadline?.toISOString() ?? null : buildItemFlags(order as any, item as any).returnWindowEndsAt,
    ...(priceDelta !== undefined ? { priceDelta, currentItemTotal: Number(item.unitPrice) * item.quantity, newItemPrice } : {}),
  });
});

/**
 * POST /api/returns/exchange
 * Body: { orderId|orderNumber, productId, variantId?, newProductId, newVariantId?, reason?,
 *         razorpayOrderId?, razorpayPaymentId?, razorpaySignature? }  (payment triple only for upgrades)
 *
 * Money is settled BEFORE the exchange is recorded as done:
 *  - upgrade (delta > 0): first call -> 402 EXCHANGE_PAYMENT_REQUIRED with a server-created Razorpay order for the delta
 *    (computed from the exchanged ITEM, never the order total). Second call with the payment triple verifies it
 *    (signature, order notes, amount) and only then claims a slot.
 *  - downgrade (delta < 0): slot claimed as a pending exchange, the difference refunded idempotently
 *    (reversalKey per order/item/slot); only a successful refund approves the exchange. A failure releases the slot.
 * The order stays DELIVERED; exchanges are Return rows (isExchange) + Order.exchangeCount, capped at 2 atomically.
 */
export const createExchange = asyncHandler(async (req: Request, res: Response) => {
  const { orderId, orderNumber, productId, variantId, newProductId, newVariantId, reason, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
  const authUserId = (req as any).user?.id;

  if (!authUserId) {
    res.status(401).json({ error: "Authentication required", code: "AUTH_REQUIRED" });
    return;
  }
  if (!newProductId) {
    res.status(400).json({ error: "newProductId is required to process an exchange", code: "NEW_PRODUCT_REQUIRED" });
    return;
  }
  if (!orderId && !orderNumber) {
    res.status(400).json({ error: "orderId or orderNumber is required to process an exchange", code: "ORDER_REQUIRED" });
    return;
  }

  const order = await prisma.order.findUnique({
    where: orderId ? { id: String(orderId) } : { orderNumber: String(orderNumber) },
    include: { items: { include: { product: true } }, seller: { include: { onboarding: true } }, user: true },
  });

  if (!order || order.userId !== authUserId) {
    res.status(404).json({ error: "Original order not found for exchange", code: "ORDER_NOT_FOUND" });
    return;
  }

  const picked = pickOrderItem(order.items, productId ? String(productId) : undefined, variantId ? String(variantId) : undefined);
  if (!picked.item) {
    res.status(400).json({ error: picked.error, code: picked.code });
    return;
  }
  const origItem = picked.item;

  // A pending exchange of this item (slot claimed earlier, refund/approval not finished) is resumed, not re-claimed.
  let pending: any = await prisma.return.findFirst({
    where: { orderId: order.id, isExchange: true, status: ReturnStatus.REQUESTED, productId: origItem.productId },
    include: { order: true, product: true },
    orderBy: { createdAt: "asc" },
  });

  if (!pending) {
    // Delivered, inside the window, seller policy allows it, fewer than 2 used. (Reward-locked orders may still exchange.)
    const elig = evaluateExchangeEligibility({ ...order, items: [{ product: origItem.product }] });
    if (!elig.ok) {
      res.status(elig.httpStatus).json({ success: false, code: elig.code, error: elig.error });
      return;
    }
  }

  const newProduct = await prisma.product.findUnique({ where: { id: String(pending?.newProductId || newProductId) }, include: { variants: true } });
  if (!newProduct) {
    res.status(404).json({ error: "Replacement product not found in catalog", code: "NEW_PRODUCT_NOT_FOUND" });
    return;
  }
  const rep = replacementUnitPrice(newProduct, newVariantId ? String(newVariantId) : null);
  if (!rep.variantOk) {
    res.status(400).json({ error: "That replacement variant does not exist.", code: "NEW_VARIANT_NOT_FOUND" });
    return;
  }

  // Price of the EXCHANGED ITEM only (line), never the whole order total.
  const oldUnit = Number(origItem.unitPrice);
  const newPrice = rep.price * origItem.quantity;
  const oldPrice = oldUnit * origItem.quantity;
  const deltaPaise = pending ? toPaise(pending.exchangeDelta) : exchangeDeltaPaise(oldUnit, rep.price, origItem.quantity);
  const delta = deltaPaise / 100;
  const isSameSeller = order.sellerId === newProduct.sellerId;

  const settlement0 = await prisma.settlement.findFirst({
    where: { OR: [{ orderId: order.id }, { orderNumber: order.orderNumber }] },
    orderBy: { createdAt: "desc" },
  });

  // ---- Upgrade: collect the money before anything is recorded ------------------------------------------------
  let verifiedPaymentId: string | null = pending?.deltaPaymentId ?? null;
  if (!pending && deltaPaise > 0) {
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      try {
        const rz = await razorpayService.createOrder({
          amount: deltaPaise,
          receipt: `exch_${order.id.slice(0, 8)}_${order.exchangeCount + 1}`,
          notes: {
            kind: "EXCHANGE_DELTA", orderId: order.id, orderItemId: origItem.id, newProductId: newProduct.id,
            newVariantId: String(newVariantId || ""), userId: authUserId, amountPaise: String(deltaPaise),
          },
        });
        res.status(402).json({
          success: false,
          code: "EXCHANGE_PAYMENT_REQUIRED",
          error: `Pay the price difference of ₹${delta.toFixed(2)} to complete this exchange.`,
          priceDelta: delta,
          amountPaise: deltaPaise,
          razorpay: { orderId: rz.order_id, keyId: rz.key_id, amount: rz.amount, currency: rz.currency },
        });
      } catch (e: any) {
        res.status(502).json({ success: false, code: "EXCHANGE_PAYMENT_ORDER_FAILED", error: e?.message || "Could not start the payment." });
      }
      return;
    }
    try {
      if (!razorpayService.verifyPaymentSignature(String(razorpayOrderId), String(razorpayPaymentId), String(razorpaySignature))) {
        res.status(400).json({ success: false, code: "EXCHANGE_PAYMENT_INVALID", error: "Payment signature could not be verified." });
        return;
      }
      const paid = await razorpayService.fetchVerifiedPayment(String(razorpayOrderId), String(razorpayPaymentId));
      if (paid && paid.amountPaise < deltaPaise) {
        res.status(400).json({ success: false, code: "EXCHANGE_PAYMENT_INVALID", error: "The payment is lower than the price difference." });
        return;
      }
      if (paid) {
        const notes = await razorpayService.fetchOrderNotes(String(razorpayOrderId));
        const bound =
          notes.kind === "EXCHANGE_DELTA" && notes.orderId === order.id && notes.orderItemId === origItem.id &&
          notes.newProductId === newProduct.id && notes.userId === authUserId && Number(notes.amountPaise) === deltaPaise;
        if (!bound) {
          res.status(400).json({ success: false, code: "EXCHANGE_PAYMENT_INVALID", error: "This payment was not made for this exchange." });
          return;
        }
      }
    } catch (e: any) {
      res.status(400).json({ success: false, code: "EXCHANGE_PAYMENT_INVALID", error: e?.message || "Payment could not be verified." });
      return;
    }
    verifiedPaymentId = String(razorpayPaymentId);
  }

  // If an existing pending REQUESTED exchange already exists for this item, return it cleanly (idempotent)
  if (pending) {
    res.status(200).json({
      success: true,
      autoApproved: false,
      status: "REQUESTED",
      duplicate: true,
      message: "Exchange request already submitted and awaiting seller approval.",
      data: pending,
      exchangesUsed: order.exchangeCount,
      exchangesLeft: Math.max(0, MAX_EXCHANGES_PER_ORDER - order.exchangeCount),
    });
    return;
  }

  // ---- 1. Claim an exchange slot atomically (cap 2 per order) in REQUESTED state ------------------------------
  let ret: any = null;
  let slot = order.exchangeCount;
  try {
    const claimed = await prisma.$transaction(async (tx) => {
      const upd = await tx.order.updateMany({
        where: { id: order.id, status: OrderStatus.DELIVERED, exchangeCount: { lt: MAX_EXCHANGES_PER_ORDER } },
        data: { exchangeCount: { increment: 1 } },
      });
      if (upd.count === 0) return null;
      const after = await tx.order.findUniqueOrThrow({ where: { id: order.id }, select: { exchangeCount: true } });
      const row = await tx.return.create({
        data: {
          orderId: order.id,
          productId: origItem.productId,
          orderItemId: origItem.id,
          variantId: origItem.variantId ?? null,
          quantity: origItem.quantity,
          lineTotal: oldPrice,
          newProductId: newProduct.id,
          exchangeDelta: delta,
          deltaPaymentId: verifiedPaymentId,
          reason: `EXCHANGE: ${reason || "Exchange request"} (Exchanged for: ${newProduct.name})`,
          refundAmount: delta < 0 ? Math.abs(delta) : 0,
          status: ReturnStatus.REQUESTED,
          isExchange: true,
        },
        include: { order: true, product: true },
      });
      return { row, slot: after.exchangeCount };
    });
    if (!claimed) {
      if (verifiedPaymentId) {
        // Paid but no slot left: give the money back (idempotent, keyed on the payment).
        const undo = await issueRefundOnce({ paymentId: verifiedPaymentId, amountPaise: deltaPaise, reversalKey: `EXCHANGE_DELTA_UNDO:${verifiedPaymentId}`, notes: { orderNumber: order.orderNumber }, reason: "Exchange not possible" }).catch((e: any) => ({ success: false, error: e.message }));
        if (!undo.success) console.error(`[Exchange][ALERT] #${order.orderNumber}: payment ${verifiedPaymentId} taken but exchange refused AND undo-refund failed: ${(undo as any).error}`);
      }
      res.status(409).json({
        success: false,
        code: "EXCHANGE_LIMIT_REACHED",
        error: `This order can't be exchanged again (maximum ${MAX_EXCHANGES_PER_ORDER}, or its status just changed).${verifiedPaymentId ? " Your payment is being refunded." : ""}`,
      });
      return;
    }
    ret = claimed.row;
    slot = claimed.slot;
  } catch (e: any) {
    if (e?.code === "P2002") {
      res.status(409).json({ success: false, code: "EXCHANGE_PAYMENT_ALREADY_USED", error: "This payment was already used for an exchange." });
      return;
    }
    throw e;
  }

  // ---- 2. Notify Seller Dashboard & WhatsApp (Accept / Decline buttons) ---------------------------------------
  await prisma.notification.create({
    data: {
      sellerId: order.sellerId,
      type: NotificationType.ORDER,
      title: `Exchange Requested (Approval Required): #${order.orderNumber}`,
      body: `Customer requested exchange of ${origItem.product?.name || "item"} (SKU: ${origItem.product?.sku || "SKU"}) for ${newProduct.name} (SKU: ${newProduct.sku || "SKU"}). Tap Accept or Decline via WhatsApp or Seller Dashboard within ${SELLER_RETURN_SLA_HOURS} hours.`,
      metadata: {
        returnId: ret.id,
        orderId: order.id,
        orderNumber: order.orderNumber,
        isExchange: true,
        originalSku: origItem.product?.sku || "SKU",
        replacementSku: newProduct.sku || "SKU",
      },
    },
  }).catch(() => {});

  try {
    const sellerPhone = order.seller?.phone || (order.seller?.onboarding as any)?.signatoryMobile;
    if (sellerPhone && typeof (metaWhatsAppService as any).sendExchangeRequestAlert === "function" && (await sellerWantsWhatsapp(order.sellerId))) {
      const wa = await metaWhatsAppService.sendExchangeRequestAlert({
        sellerPhone,
        sellerName: order.seller?.businessName || undefined,
        orderNumber: order.orderNumber,
        returnId: ret.id,
        originalProductName: origItem.product?.name || "Product",
        originalSku: origItem.product?.sku || "SKU",
        replacementProductName: newProduct.name || "Replacement Product",
        replacementSku: newProduct.sku || "SKU",
        reason: String(reason || "Exchange request"),
        slaHours: SELLER_RETURN_SLA_HOURS,
      });
      if (wa.success && wa.messageId) {
        await prisma.return.update({ where: { id: ret.id }, data: { sellerWhatsappMessageId: wa.messageId } }).catch(() => {});
      } else if (!wa.success) {
        console.warn(`[Exchange] WhatsApp to seller failed for exchange ${ret.id}: ${wa.error}`);
      }
    }
  } catch (waErr: any) {
    console.warn(`[Exchange] WhatsApp to seller errored for exchange ${ret.id}: ${waErr?.message}`);
  }

  if (order.userId) {
    await createUserNotificationSafely({
      userId: order.userId,
      category: "orders",
      templateKey: "EXCHANGE_REQUESTED",
      vars: { orderNumber: order.orderNumber, newProduct: newProduct.name, hours: SELLER_RETURN_SLA_HOURS },
      title: `Exchange Requested · #${order.orderNumber}`,
      body: `We received your exchange request for ${newProduct.name}. The seller will respond within ${SELLER_RETURN_SLA_HOURS} hours.`,
      screen: "orders",
      params: { highlightOrderId: order.id, orderNumber: order.orderNumber },
      actionLabel: "Track Order",
      metadata: {
        type: "EXCHANGE_REQUESTED",
        orderId: order.id,
        orderNumber: order.orderNumber,
        returnId: ret.id,
      },
    });
  }

  res.status(201).json({
    success: true,
    autoApproved: false,
    status: "REQUESTED",
    message: "Exchange request submitted. Waiting for seller approval.",
    data: ret,
    exchangesUsed: slot,
    exchangesLeft: Math.max(0, MAX_EXCHANGES_PER_ORDER - slot),
  });
});

/**
 * Approves a pending (REQUESTED) exchange from either Seller Dashboard or WhatsApp [Accept Exchange] button.
 * Idempotent: if already APPROVED, returns noop=true without re-booking or re-refunding.
 */
export async function approveExchangeRequest(
  returnId: string,
  sellerId?: string
): Promise<{ ok: boolean; statusCode?: number; code?: string; error?: string; noop?: boolean; data?: any; reverseDetails?: any; routing?: any; customerRefundResult?: any }> {
  const existing = await prisma.return.findFirst({
    where: { id: returnId, isExchange: true, ...(sellerId ? { order: { sellerId } } : {}) },
    include: {
      order: { include: { items: { include: { product: true } }, seller: { include: { onboarding: true } } } },
      product: true,
    },
  });

  if (!existing) {
    return { ok: false, statusCode: 404, code: "EXCHANGE_NOT_FOUND", error: "Exchange request not found" };
  }
  if (existing.status === ReturnStatus.APPROVED) {
    return { ok: true, noop: true, data: existing, reverseDetails: null, routing: { routingSummary: null, clawbackResult: null } };
  }
  if (existing.status !== ReturnStatus.REQUESTED) {
    return { ok: false, statusCode: 409, code: "INVALID_EXCHANGE_TRANSITION", error: `Exchange is already ${existing.status}.` };
  }

  const order =
    existing.order ||
    (await prisma.order.findUnique({
      where: { id: existing.orderId },
      include: { items: { include: { product: true } }, seller: { include: { onboarding: true } } },
    }));
  if (!order) {
    return { ok: false, statusCode: 404, code: "ORDER_NOT_FOUND", error: "Order not found for exchange" };
  }
  const newProduct = await prisma.product.findUnique({ where: { id: String(existing.newProductId || existing.productId) } });
  if (!newProduct) {
    return { ok: false, statusCode: 404, code: "NEW_PRODUCT_NOT_FOUND", error: "Replacement product not found in catalog" };
  }

  const oldPrice = Number(existing.lineTotal ?? 0);
  const deltaPaise = toPaise(existing.exchangeDelta);
  const delta = deltaPaise / 100;
  const newPrice = Number((oldPrice + delta).toFixed(2));
  const isSameSeller = order.sellerId === newProduct.sellerId;

  let customerRefundResult: any = null;
  if (deltaPaise < 0 && !existing.deltaRefundId) {
    const refundPaise = Math.abs(deltaPaise);
    const settlement0 = await prisma.settlement.findFirst({
      where: { OR: [{ orderId: order.id }, { orderNumber: order.orderNumber }] },
      orderBy: { createdAt: "desc" },
    });
    const key = `EXCHANGE_DELTA:${order.id}:${existing.orderItemId || existing.productId}:${order.exchangeCount || 1}`;
    try {
      if (!settlement0?.razorpayPaymentId) throw new SettlementMissingError(`No Razorpay payment found for order #${order.orderNumber}.`);
      customerRefundResult = await issueRefundOnce({
        paymentId: settlement0.razorpayPaymentId,
        amountPaise: refundPaise,
        reversalKey: key,
        orderId: order.id,
        orderCapPaise: Math.max(0, toPaise(order.totalAmount)),
        notes: { orderNumber: order.orderNumber, returnId: existing.id },
        reason: "Exchange downgrade refund",
      });
    } catch (e: any) {
      customerRefundResult = { success: false, error: e?.message || String(e), inProgress: e?.code === "REFUND_IN_PROGRESS" };
    }
    if (!customerRefundResult.success) {
      console.error(`[Exchange][ALERT] #${order.orderNumber}: downgrade refund of ₹${refundPaise / 100} failed: ${customerRefundResult.error}`);
      return {
        ok: false,
        statusCode: 502,
        code: customerRefundResult.inProgress ? "EXCHANGE_REFUND_PENDING" : "EXCHANGE_REFUND_FAILED",
        error: customerRefundResult.inProgress
          ? "The refund of the price difference is still being processed. Retry in a minute."
          : "We could not refund the price difference, so the exchange was not approved yet. Please try again.",
      };
    }
    await prisma.return.update({
      where: { id: existing.id },
      data: { deltaRefundId: customerRefundResult.providerId ?? null, cashRefunded: refundPaise / 100 },
    });
  }

  const won = await prisma.return.updateMany({
    where: { id: existing.id, status: ReturnStatus.REQUESTED },
    data: { status: ReturnStatus.APPROVED },
  });
  const ret = await prisma.return.findUniqueOrThrow({ where: { id: existing.id }, include: { order: true, product: true } });
  if (won.count === 0) {
    return { ok: true, noop: true, data: ret, reverseDetails: null, routing: { routingSummary: null, clawbackResult: null } };
  }

  let reverseDetails: any = null;
  try {
    reverseDetails = await bookReturnPickup(ret, order, { refundAmount: delta < 0 ? Math.abs(delta) : 0 });
  } catch (shipErr: any) {
    console.error(`[Exchange] Return pickup NOT booked for #${order.orderNumber}: ${shipErr.message}`);
    await prisma.notification.create({
      data: {
        sellerId: order.sellerId,
        type: NotificationType.ORDER,
        title: `Action needed: return pickup not booked #${order.orderNumber}`,
        body: `Exchange approved, but the pickup of the old item could not be booked: ${shipErr.message}`,
        metadata: { returnId: ret.id, orderId: order.id },
      },
    }).catch(() => {});
  }

  let routing: { routingSummary: any; clawbackResult: any } = { routingSummary: null, clawbackResult: null };
  const routeClaim = await prisma.return.updateMany({ where: { id: ret.id, exchangeRoutedAt: null }, data: { exchangeRoutedAt: new Date() } });
  if (routeClaim.count === 1) {
    try {
      routing = await routeExchange({
        order, ret, newProduct, oldPrice, newPrice, delta, isSameSeller, reverseDetails,
        itemsSubtotalPaise: order.items.reduce((s: number, i: any) => s + toPaise(i.unitPrice) * i.quantity, 0),
        lineValuePaise: toPaise(oldPrice),
      });
    } catch (e: any) {
      console.error(`[Exchange][ALERT] #${order.orderNumber}: seller routing failed (${e.message}); exchange stays approved, ops must fix the payout.`);
      await prisma.return.updateMany({ where: { id: ret.id }, data: { exchangeRoutedAt: null } }).catch(() => {});
    }
  }

  await prisma.notification.create({
    data: {
      sellerId: order.sellerId,
      type: NotificationType.ORDER,
      title: `Exchange Approved: #${order.orderNumber}`,
      body: `Exchange request for ${ret.product?.name || "item"} -> ${newProduct.name} was approved and reverse pickup scheduled.`,
      metadata: { returnId: ret.id, orderId: order.id, orderNumber: order.orderNumber, isExchange: true },
    },
  }).catch(() => {});

  if (order.userId) {
    await createUserNotificationSafely({
      userId: order.userId,
      category: "orders",
      templateKey: "EXCHANGE_CONFIRMED",
      vars: { orderNumber: order.orderNumber, newProduct: newProduct.name },
      title: `Exchange Confirmed · #${order.orderNumber}`,
      body: `Your exchange to ${newProduct.name} is approved and scheduled.`,
      screen: "orders",
      params: { highlightOrderId: order.id, orderNumber: order.orderNumber },
      actionLabel: "Track Order",
      metadata: {
        type: "EXCHANGE_CONFIRMED",
        orderId: order.id,
        orderNumber: order.orderNumber,
        returnId: ret.id,
      },
    });
  }

  return { ok: true, noop: false, data: ret, reverseDetails, routing, customerRefundResult };
}

/**
 * Declines a pending (REQUESTED) exchange from either Seller Dashboard or WhatsApp [Decline Exchange] button.
 * Releases the order's exchangeCount slot and refunds any upgrade delta payment if collected.
 */
export async function declineExchangeRequest(
  returnId: string,
  sellerId?: string
): Promise<{ ok: boolean; statusCode?: number; code?: string; error?: string; noop?: boolean; data?: any }> {
  const existing = await prisma.return.findFirst({
    where: { id: returnId, isExchange: true, ...(sellerId ? { order: { sellerId } } : {}) },
    include: { order: true, product: true },
  });

  if (!existing) {
    return { ok: false, statusCode: 404, code: "EXCHANGE_NOT_FOUND", error: "Exchange request not found" };
  }
  if (existing.status === ReturnStatus.REJECTED) {
    return { ok: true, noop: true, data: existing };
  }
  if (existing.status !== ReturnStatus.REQUESTED) {
    return { ok: false, statusCode: 409, code: "INVALID_EXCHANGE_TRANSITION", error: `Exchange is already ${existing.status}.` };
  }

  const order =
    existing.order ||
    (await prisma.order.findUnique({
      where: { id: existing.orderId },
    }));
  if (!order) {
    return { ok: false, statusCode: 404, code: "ORDER_NOT_FOUND", error: "Order not found for exchange" };
  }
  const deltaPaise = toPaise(existing.exchangeDelta);

  if (existing.deltaPaymentId && deltaPaise > 0) {
    const undo = await issueRefundOnce({
      paymentId: existing.deltaPaymentId,
      amountPaise: deltaPaise,
      reversalKey: `EXCHANGE_DECLINE_UNDO:${existing.deltaPaymentId}`,
      notes: { orderNumber: order.orderNumber, returnId: existing.id },
      reason: "Exchange declined by seller",
    }).catch((e: any) => ({ success: false, error: e?.message || String(e) }));
    if (!undo.success) {
      console.error(`[Exchange][ALERT] #${order.orderNumber}: decline refund for payment ${existing.deltaPaymentId} failed: ${(undo as any).error}`);
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const upd = await tx.return.updateMany({
      where: { id: existing.id, status: ReturnStatus.REQUESTED },
      data: { status: ReturnStatus.REJECTED },
    });
    if (upd.count > 0) {
      await tx.order.updateMany({
        where: { id: order.id, exchangeCount: { gt: 0 } },
        data: { exchangeCount: { decrement: 1 } },
      });
    }
    return tx.return.findUniqueOrThrow({ where: { id: existing.id }, include: { order: true, product: true } });
  });

  await prisma.notification.create({
    data: {
      sellerId: order.sellerId,
      type: NotificationType.ORDER,
      title: `Exchange Declined: #${order.orderNumber}`,
      body: `Exchange request for ${existing.product?.name || "item"} was declined.`,
      metadata: { returnId: existing.id, orderId: order.id, orderNumber: order.orderNumber, isExchange: true },
    },
  }).catch(() => {});

  if (order.userId) {
    await createUserNotificationSafely({
      userId: order.userId,
      category: "orders",
      templateKey: "EXCHANGE_DECLINED",
      vars: { orderNumber: order.orderNumber, product: existing.product?.name || "your item" },
      title: `Exchange Declined · #${order.orderNumber}`,
      body: `The seller declined your exchange request for ${existing.product?.name || "your item"}.`,
      screen: "orders",
      params: { highlightOrderId: order.id, orderNumber: order.orderNumber },
      actionLabel: "View Order",
      metadata: {
        type: "EXCHANGE_DECLINED",
        orderId: order.id,
        orderNumber: order.orderNumber,
        returnId: existing.id,
      },
    });
  }

  return { ok: true, noop: false, data: updated };
}
