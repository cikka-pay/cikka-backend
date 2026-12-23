/**
 * Shared money/reward reversal for a Mall order: buyer cancel, seller cancel, SLA auto-cancel,
 * approved return, RTO. Each step is idempotent and keyed on the reversal (return id / order id),
 * so a retry after a partial failure completes the remaining steps without paying twice.
 *  1. C-Cart CI Points burned at checkout   -> Main Account
 *  2. Mall cashback used as a discount       -> Main Account cash
 *  3. Earned cashback + CI points of THIS order (its reward grant) -> clawed back from the Rewards Wallet
 *  4. Real cash paid via Razorpay            -> original payment method
 *  5. Seller's on-hold Route transfer of THIS order -> reversed
 */
import { prisma } from "../config/prisma";
import { OrderStatus, WalletTxType } from "../generated/prisma/client";
import { walletService } from "./wallet.service";
import { issueRefundOnce, reverseTransferOnce } from "./refundClaim.service";
import { restockForOrder } from "./stock.service";
import { planItemReturn, toPaise } from "./returnMath";
import { RewardsCalcService } from "./rewardsCalc.service";
import { getMallCashbackUsedForOrder, restoreMallCashbackForOrder } from "./mallCashback.service";
import { paymentOrderIdOf, reverseMallPurchaseRewards } from "./orderRewardsReversal.service";
import { DEFAULT_SETTLEMENT_CONFIG } from "./settlementCalculator.service";
import { computeCashRefundRupees } from "./returnEligibility.service";
import { onOrderReversed } from "./orderReversalHooks.service";

export type ReversalKind = "CANCEL" | "RETURN" | "RTO";

/** Buyer platform fee charged once per cart: ₹9.99 + 18% GST. */
export const CART_PLATFORM_FEE_TOTAL =
  Math.round(DEFAULT_SETTLEMENT_CONFIG.customerPlatformFee * (1 + DEFAULT_SETTLEMENT_CONFIG.gstRate / 100) * 100) / 100;

/** True when every seller order created by this cart's payment is cancelled. */
export async function isWholeCartCancelled(orderNumber: string): Promise<boolean> {
  const rzpOrderId = paymentOrderIdOf(orderNumber);
  const siblings = await prisma.order.findMany({
    where: { OR: [{ orderNumber: rzpOrderId }, { orderNumber: { startsWith: `${rzpOrderId}-` } }] },
    select: { status: true },
  });
  return siblings.length > 0 && siblings.every((o) => o.status === OrderStatus.CANCELLED);
}

/** No Settlement row exists for an order that took real money: the refund can't be issued automatically. */
export class SettlementMissingError extends Error {
  code = "SETTLEMENT_MISSING" as const;
}

export const isRewardsStoreOrder = (order: { orderNumber: string; customerName: string | null }) =>
  order.orderNumber.startsWith("ORD-RW-") || Boolean(order.customerName && order.customerName.includes("RDM-"));

export async function settleOrderReversal(
  order: any,
  opts: { kind: ReversalKind; /** return id for RETURN, order id otherwise */ reversalId: string; reasonLabel: string }
) {
  const { kind, reversalId, reasonLabel } = opts;
  if (order?.isReplacement) {
    // Free replacement (damage claim): no payment, settlement, rewards or payout exist to reverse.
    return {
      pointsRestored: 0, cashbackRestored: 0, cashRefunded: 0, cashRefundId: undefined as string | undefined,
      transferReversed: false, rewardsReversed: { pointsReversed: 0, cashbackReversed: 0, pointsShortfall: 0, cashShortfallPaise: 0 },
      alreadyReversed: true,
    } as any;
  }
  const cancel = kind === "CANCEL";
  const reversalKey = `${kind}:${reversalId}`;
  const verb = cancel ? "cancelled" : kind === "RETURN" ? "returned" : "returned to origin (RTO)";
  // Cancel keeps its historical per-order ledger keys; return / RTO key on the reversal.
  const keyOpt = cancel ? undefined : reversalKey;

  const settlement = await prisma.settlement.findFirst({
    where: {
      OR: [
        { orderId: order.id },
        { orderNumber: order.orderNumber },
        // Rewards Store orders store the order number inside the breakdown
        { ledgerBreakdown: { path: ["orderId"], equals: order.orderNumber } },
      ],
    },
    orderBy: { createdAt: "desc" },
  });
  const ledger: any = (settlement?.ledgerBreakdown as any) || {};

  // Another reversal (e.g. RTO) already settled this order under a different key: never pay twice.
  if (ledger.reversalKey && ledger.reversalKey !== reversalKey && ledger.reversedAt) {
    console.warn(`[OrderReversal] #${order.orderNumber}: already reversed as ${ledger.reversalKey}; ${reversalKey} skipped.`);
    return {
      pointsRestored: 0, cashbackRestored: 0, cashRefunded: 0, cashRefundId: ledger.cancelRefundId as string | undefined,
      transferReversed: true, rewardsReversed: { pointsReversed: 0, cashbackReversed: 0, pointsShortfall: 0, cashShortfallPaise: 0 },
      alreadyReversed: true,
    };
  }

  // 1. C-Cart points -> Main (exact points burned; fallback 6 CI Points = ₹1).
  let pointsRestored = 0;
  if (order.userId && isRewardsStoreOrder(order)) {
    const burned = Number(ledger.pointsBurned);
    pointsRestored =
      Number.isFinite(burned) && burned > 0
        ? Math.round(burned)
        : Math.round(Number(order.totalAmount) * RewardsCalcService.CI_POINTS_PER_RUPEE);
    if (pointsRestored > 0) {
      await walletService.creditPoints(order.userId, pointsRestored, WalletTxType.EARN_ADMIN, {
        description: `Order #${order.orderNumber} ${verb} • CI Points restored to Main Account`,
        idempotencyKey: cancel ? `ORDER_CANCEL_REFUND:${order.id}` : `ORDER_REVERSAL_REFUND:${reversalKey}`,
        orderId: order.id,
        pool: "MAIN",
      });
    }
  }

  // 2. Mall cashback discount -> Main cash
  const cashbackRestored = await restoreMallCashbackForOrder(order, { reversalKey: keyOpt, label: verb });

  // 3. Rewards this purchase EARNED -> taken back from the Rewards Wallet (shortfall recorded, flag 58)
  const rewardsReversed = await reverseMallPurchaseRewards(order, cancel ? order.id : reversalKey);

  // 4. Real cash paid -> original payment method
  let cashRefunded = 0;
  let cashRefundId: string | undefined = ledger.cancelRefundId;
  let feePaid: number;
  let cartFeeDue = 0;
  if (ledger.customerFeePaid !== undefined) {
    feePaid = 0;
    if (cancel && settlement?.razorpayPaymentId) {
      const siblings = await prisma.settlement.findMany({
        where: { razorpayPaymentId: settlement.razorpayPaymentId },
        select: { ledgerBreakdown: true, order: { select: { status: true } } },
      });
      const allCancelled =
        siblings.length > 0 && siblings.every((s) => s.order?.status === OrderStatus.CANCELLED);
      if (allCancelled) {
        const totalFee = siblings.reduce((sum, s) => {
          const lb = (s.ledgerBreakdown as Record<string, any>) || {};
          return sum + (Number(lb.customerFeePaid) || 0);
        }, 0);
        cartFeeDue = totalFee > 0 ? Math.round(totalFee * 100) / 100 : CART_PLATFORM_FEE_TOTAL;
      }
    }
  } else if (!cancel) {
    // Return / RTO: stored order total minus the cashback discount. Never a client value.
    feePaid = computeCashRefundRupees(order.totalAmount, cashbackRestored);
  } else {
    const itemsValue = Number(settlement?.grossSales ?? 0);
    // The once-per-cart platform fee is refunded under its own per-payment claim (CARTFEE:<rzpOrderId>)
    // below, so two simultaneous last-cancels can never both refund it (flag 3).
    cartFeeDue = (await isWholeCartCancelled(order.orderNumber)) ? CART_PLATFORM_FEE_TOTAL : 0;
    feePaid = Math.max(0, Math.round((itemsValue - cashbackRestored) * 100) / 100);
  }
  if (!settlement && !isRewardsStoreOrder(order) && !cashRefundId) {
    const due = Math.max(feePaid, computeCashRefundRupees(order.totalAmount, cashbackRestored));
    if (due > 0) {
      console.error(`[OrderReversal][ALERT] #${order.orderNumber}: no settlement row, cannot refund ₹${due}. Manual refund required.`);
      throw new SettlementMissingError(`No settlement found for order #${order.orderNumber}; cash refund of ₹${due} not issued.`);
    }
  }
  if (settlement && !settlement.razorpayPaymentId && feePaid > 0 && !cashRefundId && !isRewardsStoreOrder(order)) {
    console.error(`[OrderReversal][ALERT] #${order.orderNumber}: settlement has no Razorpay payment id, ₹${feePaid} NOT refunded.`);
  }
  if (settlement?.razorpayPaymentId && feePaid > 0 && !cashRefundId) {
    // Claim in DB first, reuse an existing Razorpay refund by notes.reversalKey, persist the id at once (flag 66).
    const refund = await issueRefundOnce({
      paymentId: settlement.razorpayPaymentId,
      amountPaise: Math.round(feePaid * 100),
      reversalKey,
      orderId: order.id,
      orderCapPaise: Math.round(feePaid * 100),
      notes: { orderNumber: order.orderNumber },
      reason: cancel ? "Order cancelled before dispatch" : "RTO: delivery failed",
    });
    if (!refund.success) throw new Error(`Cash refund failed: ${refund.error}`);
    cashRefundId = refund.providerId;
    cashRefunded = feePaid;
    await prisma.settlement.update({
      where: { id: settlement.id },
      data: { ledgerBreakdown: { ...ledger, cancelRefundId: cashRefundId ?? null, reversalKey } },
    });
    ledger.cancelRefundId = cashRefundId;
    ledger.reversalKey = reversalKey;
  } else if (cashRefundId) {
    cashRefunded = feePaid;
  }

  // 4b. Cart platform fee: refunded exactly once per Razorpay payment, whichever cancel finishes the cart.
  if (cartFeeDue > 0 && settlement?.razorpayPaymentId) {
    const feeKey =
      ledger.customerFeePaid !== undefined
        ? `CARTFEE:${settlement.razorpayPaymentId}`
        : `CARTFEE:${paymentOrderIdOf(order.orderNumber)}`;
    const feeRefund = await issueRefundOnce({
      paymentId: settlement.razorpayPaymentId,
      amountPaise: Math.round(cartFeeDue * 100),
      reversalKey: feeKey,
      notes: { orderNumber: order.orderNumber, type: "cart_platform_fee" },
      reason: "Cart platform fee refunded: whole cart cancelled",
    });
    if (!feeRefund.success) throw new Error(`Cart fee refund failed: ${feeRefund.error}`);
    if (!feeRefund.reused) cashRefunded += cartFeeDue;
  }

  // 5. Reverse the seller's held payout (this order's settlement only)
  let transferReversed = settlement?.transferStatus === "REVERSED";
  if (settlement?.razorpayTransferId && !transferReversed) {
    if (settlement.transferStatus === "ON_HOLD") {
      const rev = await reverseTransferOnce({
        transferId: settlement.razorpayTransferId,
        amountPaise: Math.max(1, toPaise(settlement.netPayable)),
        reverseAll: true,
        reversalKey: `${reversalKey}:TRANSFER`,
        orderId: order.id,
        reason: `Order #${order.orderNumber} ${verb}`,
      });
      if (!rev.success) throw new Error(`Seller transfer reversal failed: ${rev.error}`);
      transferReversed = true;
    } else {
      console.error(
        `[OrderReversal][ALERT] #${order.orderNumber}: seller transfer is ${settlement.transferStatus}, not ON_HOLD. Payout already released; recover from seller manually.`
      );
    }
  }

  if (settlement) {
    const { reversalPending: _pending, ...rest } = ledger;
    await prisma.settlement.update({
      where: { id: settlement.id },
      data: {
        ...(transferReversed ? { transferStatus: "REVERSED" } : {}),
        failureReason: `Order ${verb} (${reasonLabel})`,
        ledgerBreakdown: {
          ...rest,
          cancelRefundId: cashRefundId ?? null,
          reversalKey,
          reversalKind: kind,
          reversedAt: ledger.reversedAt ?? new Date().toISOString(),
          ...(cancel ? { cancelledAt: new Date().toISOString() } : {}),
        },
      },
    });
  }

  await onOrderReversed(order.id);
  return { pointsRestored, cashbackRestored, cashRefunded, cashRefundId, transferReversed, rewardsReversed, alreadyReversed: false };
}

/** Buyer/seller/SLA cancellation (before dispatch). */
export function settleOrderCancellation(order: any, reasonLabel: string) {
  return settleOrderReversal(order, { kind: "CANCEL", reversalId: order.id, reasonLabel });
}

/** Latest settlement row of an order (by id, number, or Rewards Store breakdown). */
async function findOrderSettlement(order: { id: string; orderNumber: string }) {
  return prisma.settlement.findFirst({
    where: { OR: [{ orderId: order.id }, { orderNumber: order.orderNumber }] },
    orderBy: { createdAt: "desc" },
  });
}

export interface ReturnSettlementResult {
  pointsRestored: number;
  cashbackRestored: number;
  cashRefunded: number;
  cashRefundId?: string;
  transferReversed: boolean;
  rewardsReversed: { pointsReversed: number; cashbackReversed: number; pointsShortfall: number; cashShortfallPaise: number };
  alreadyReversed: boolean;
  isFinal: boolean;
}

/**
 * Freeze the money plan of ONE per-item return under the order's row lock (so two returns settling at once
 * can't both think they are "first" / "final"), and persist it on the Return. Later retries reuse the same plan.
 */
async function ensureReturnPlan(returnId: string, order: any, settlement: any) {
  const cashbackUsedPaise = toPaise(await getMallCashbackUsedForOrder(order.orderNumber));
  return prisma.$transaction(async (tx: any) => {
    if (typeof tx.$queryRaw === "function") await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id} FOR UPDATE`;
    const ret = await tx.return.findUniqueOrThrow({ where: { id: returnId } });
    if (ret.settlementPlan) return { ret, plan: ret.settlementPlan as any };
    const [items, freshOrder, siblings] = await Promise.all([
      tx.orderItem.findMany({ where: { orderId: order.id } }),
      tx.order.findUniqueOrThrow({ where: { id: order.id }, select: { totalAmount: true } }),
      tx.return.findMany({ where: { orderId: order.id } }),
    ]);
    const itemsSubtotalPaise = items.reduce((sum: number, it: any) => sum + toPaise(it.unitPrice) * it.quantity, 0);
    const item = items.find((it: any) => it.id === ret.orderItemId) ?? items.find((it: any) => it.productId === ret.productId);
    const lineTotalPaise = ret.lineTotal != null ? toPaise(ret.lineTotal) : toPaise(item?.unitPrice) * (ret.quantity || 1);
    const planned = siblings.filter((r: any) => !r.isExchange && r.id !== returnId && r.settlementPlan);
    const exchanges = siblings.filter(
      (r: any) => r.isExchange && r.productId === ret.productId && r.exchangeDelta != null && ["APPROVED", "REFUNDED"].includes(r.status)
    );
    const netDelta = exchanges.reduce((sum: number, r: any) => sum + toPaise(r.exchangeDelta), 0);
    const deltaRows = exchanges.filter((r: any) => toPaise(r.exchangeDelta) > 0 && r.deltaPaymentId);
    const transferOpen = settlement?.razorpayTransferId && settlement.transferStatus === "ON_HOLD";
    const p = planItemReturn({
      orderTotalPaise: toPaise(freshOrder.totalAmount),
      itemsSubtotalPaise,
      cashbackUsedPaise,
      lineTotalPaise,
      returnedValueBeforePaise: planned.reduce((sum: number, r: any) => sum + Number(r.settlementPlan.lineTotalPaise || 0), 0),
      cashbackRestoredBeforePaise: planned.reduce((sum: number, r: any) => sum + Number(r.settlementPlan.cashbackSharePaise || 0), 0),
      exchangeNetDeltaPaise: netDelta,
      transferTotalPaise: transferOpen ? toPaise(settlement.netPayable) : 0,
      transferReversedBeforePaise: planned.reduce((sum: number, r: any) => sum + Number(r.settlementPlan.transferReversePaise || 0), 0),
    });
    let left = p.deltaRefundPaise;
    const deltaParts: Array<{ paymentId: string; paise: number }> = [];
    for (const r of deltaRows) {
      if (left <= 0) break;
      const take = Math.min(left, toPaise(r.exchangeDelta));
      deltaParts.push({ paymentId: r.deltaPaymentId, paise: take });
      left -= take;
    }
    const plan = {
      ...p,
      version: 1,
      lineTotalPaise,
      cashbackUsedPaise,
      paidCapPaise: Math.max(0, toPaise(freshOrder.totalAmount) - cashbackUsedPaise),
      transferTotalPaise: transferOpen ? toPaise(settlement.netPayable) : 0,
      legacyFraction: itemsSubtotalPaise > 0 ? (p.isFinal ? p.remainingValueBeforePaise : lineTotalPaise) / itemsSubtotalPaise : 1,
      deltaParts,
    };
    const saved = await tx.return.update({
      where: { id: returnId },
      data: {
        settlementPlan: plan,
        lineTotal: lineTotalPaise / 100,
        refundAmount: (p.originalRefundPaise + p.deltaRefundPaise) / 100,
        cashbackRestored: p.cashbackSharePaise / 100,
      },
    });
    return { ret: saved, plan };
  });
}

/**
 * Settle ONE per-item return: cash refund of the returned line (minus its cashback share, + extra charges only for the
 * last return), cashback share -> Main, proportional reward clawback, proportional seller transfer reversal.
 * Idempotent per return id (claims + frozen plan + markers); a retry after any partial failure finishes the rest.
 */
export async function settleReturnReversal(order: any, returnId: string, reasonLabel = "Customer return approved"): Promise<ReturnSettlementResult> {
  const reversalKey = `RETURN:${returnId}`;
  const existing = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
  if (existing.settledAt) {
    return {
      pointsRestored: 0, cashbackRestored: Number(existing.cashbackRestored || 0), cashRefunded: Number(existing.cashRefunded || 0),
      cashRefundId: existing.refundId ?? undefined, transferReversed: Boolean(existing.transferReversalId),
      rewardsReversed: { pointsReversed: 0, cashbackReversed: 0, pointsShortfall: 0, cashShortfallPaise: 0 },
      alreadyReversed: true, isFinal: Boolean((existing.settlementPlan as any)?.isFinal),
    };
  }

  const settlement = await findOrderSettlement(order);
  if (!settlement && !isRewardsStoreOrder(order)) {
    console.error(`[ReturnSettlement][ALERT] return ${returnId} #${order.orderNumber}: no settlement row; refund NOT issued.`);
    throw new SettlementMissingError(`No settlement found for order #${order.orderNumber}; return ${returnId} can't be refunded automatically.`);
  }
  const { ret, plan } = await ensureReturnPlan(returnId, order, settlement);

  // 1. Cashback share -> Main cash (idempotent key per return)
  let cashbackRestored = 0;
  if (order.userId && plan.cashbackSharePaise > 0) {
    await walletService.creditCash(order.userId, plan.cashbackSharePaise, WalletTxType.EARN_CASHBACK, {
      idempotencyKey: `ORDER_REVERSAL_CASHBACK:${reversalKey}`,
      orderId: order.orderNumber,
      description: `Order #${order.orderNumber} item returned • Cashback restored to Main Account`,
      pool: "MAIN",
    });
    cashbackRestored = plan.cashbackSharePaise / 100;
  }

  // 2. Rewards earned by the returned share -> clawed back from the Rewards Wallet
  const rewardsReversed = await reverseMallPurchaseRewards(order, reversalKey, {
    portion: { num: plan.rewardNum, den: plan.rewardDen, returnId, legacyFraction: plan.legacyFraction },
  });

  // 3. Cash -> original payment (claim first, reuse Razorpay refund by reversalKey, persist id immediately)
  let cashRefundId: string | undefined = ret.refundId ?? undefined;
  let refundedPaise = 0;
  if (plan.originalRefundPaise > 0) {
    if (!settlement?.razorpayPaymentId) {
      console.error(`[ReturnSettlement][ALERT] return ${returnId} #${order.orderNumber}: no Razorpay payment id on settlement; ₹${plan.originalRefundPaise / 100} NOT refunded.`);
      throw new SettlementMissingError(`Order #${order.orderNumber} has no Razorpay payment to refund.`);
    }
    const r = await issueRefundOnce({
      paymentId: settlement.razorpayPaymentId, amountPaise: plan.originalRefundPaise, reversalKey,
      orderId: order.id, orderCapPaise: plan.paidCapPaise,
      notes: { orderNumber: order.orderNumber, returnId }, reason: "Approved customer return",
    });
    if (!r.success) throw new Error(`Cash refund failed: ${r.error}`);
    cashRefundId = r.providerId;
    refundedPaise += plan.originalRefundPaise;
    await prisma.return.update({ where: { id: returnId }, data: { refundId: cashRefundId ?? null, cashRefunded: refundedPaise / 100 } });
  }
  for (const part of (plan.deltaParts || []) as Array<{ paymentId: string; paise: number }>) {
    const r = await issueRefundOnce({
      paymentId: part.paymentId, amountPaise: part.paise, reversalKey: `${reversalKey}:DELTA:${part.paymentId}`,
      notes: { orderNumber: order.orderNumber, returnId }, reason: "Exchange upgrade amount refunded on return",
    });
    if (!r.success) throw new Error(`Exchange delta refund failed: ${r.error}`);
    refundedPaise += part.paise;
    await prisma.return.update({ where: { id: returnId }, data: { cashRefunded: refundedPaise / 100 } });
  }

  // 4. Seller's held payout: reverse the proportional part (all that is left on the last return)
  let transferReversed = false;
  if (plan.transferReversePaise > 0 && settlement?.razorpayTransferId) {
    const rev = await reverseTransferOnce({
      transferId: settlement.razorpayTransferId,
      amountPaise: plan.transferReversePaise,
      reverseAll: plan.isFinal && plan.transferReversePaise >= plan.transferTotalPaise,
      reversalKey: `${reversalKey}:TRANSFER`,
      orderId: order.id,
      orderCapPaise: plan.transferTotalPaise,
      reason: `Order #${order.orderNumber} returned (${reasonLabel})`,
    });
    if (!rev.success) throw new Error(`Seller transfer reversal failed: ${rev.error}`);
    transferReversed = true;
    await prisma.return.update({ where: { id: returnId }, data: { transferReversalId: rev.providerId ?? null } });
  } else if (settlement?.razorpayTransferId && settlement.transferStatus !== "ON_HOLD" && settlement.transferStatus !== "REVERSED") {
    console.error(`[ReturnSettlement][ALERT] #${order.orderNumber}: seller transfer is ${settlement.transferStatus}, not ON_HOLD. Payout already released; recover from seller manually.`);
  }

  if (settlement) {
    const ledger: any = (settlement.ledgerBreakdown as any) || {};
    await prisma.settlement.update({
      where: { id: settlement.id },
      data: {
        ...(plan.isFinal && transferReversed ? { transferStatus: "REVERSED" } : {}),
        failureReason: `Item returned (${reasonLabel})`,
        ledgerBreakdown: {
          ...ledger,
          ...(plan.isFinal ? { reversalKey, reversalKind: "RETURN", reversedAt: new Date().toISOString(), cancelRefundId: cashRefundId ?? ledger.cancelRefundId ?? null } : {}),
          partialReturns: [...(ledger.partialReturns || []).filter((x: any) => x.returnId !== returnId), { returnId, refundPaise: refundedPaise, at: new Date().toISOString() }],
        },
      },
    });
  }
  await prisma.return.update({ where: { id: returnId }, data: { settledAt: new Date() } });
  if (plan.isFinal) await onOrderReversed(order.id);
  return {
    pointsRestored: 0, cashbackRestored, cashRefunded: refundedPaise / 100, cashRefundId, transferReversed,
    rewardsReversed, alreadyReversed: false, isFinal: plan.isFinal,
  };
}

/**
 * Parcel of an approved return was received (Shipway reverse-shipment delivered webhook, or the seller marking it
 * REFUNDED): settle the money, THEN flip APPROVED -> REFUNDED, so the return keeps holding the order's rewards until
 * it is fully settled. Safe to call repeatedly (settlement is a no-op once `settledAt` is set).
 */
export async function finalizeReturnRefund(returnId: string, reasonLabel = `Return #${returnId}`): Promise<ReturnSettlementResult> {
  const ret = await prisma.return.findUniqueOrThrow({ where: { id: returnId }, include: { order: true } });
  if (ret.isExchange) throw new Error("Exchanges have no refund settlement.");
  // Damage claim resolved with a free replacement: never refund (the original payout/rewards stay untouched).
  if (ret.isDamageClaim && ret.resolution === "REPLACEMENT") throw new Error("Replacement claims have no refund settlement.");
  if (ret.status !== "APPROVED" && ret.status !== "REFUNDED") throw new Error(`Return ${returnId} is ${ret.status}, not approved.`);
  const result = await settleReturnReversal(ret.order, returnId, reasonLabel);
  await prisma.return.updateMany({ where: { id: returnId, status: "APPROVED" }, data: { status: "REFUNDED" } });
  return result;
}

/**
 * RTO (courier returned a SHIPPED parcel after failed delivery): full reverse path + restock.
 * Idempotent per order. On failure the settlement is flagged reversalPending so the sweep retries it.
 */
export async function settleRtoReversal(order: any) {
  const result = await settleOrderReversal(order, { kind: "RTO", reversalId: order.id, reasonLabel: "RTO: delivery failed" });
  return result;
}

/** Flag this order's settlement so the sweep retries a failed RTO reversal. */
export async function markRtoReversalPending(order: { id: string; orderNumber: string }, kind: "RTO" | "CANCEL" = "RTO") {
  const st = await prisma.settlement.findFirst({
    where: { OR: [{ orderId: order.id }, { orderNumber: order.orderNumber }] },
    orderBy: { createdAt: "desc" },
  });
  if (!st) return;
  const ledger: any = (st.ledgerBreakdown as any) || {};
  await prisma.settlement.update({ where: { id: st.id }, data: { ledgerBreakdown: { ...ledger, reversalPending: kind } } });
}

/** Retry RTO / Shipway-cancel reversals that failed (settlements flagged reversalPending). Safe to run repeatedly. */
export async function retryPendingRtoReversals(): Promise<number> {
  const pending = await prisma.settlement.findMany({
    where: { OR: [{ ledgerBreakdown: { path: ["reversalPending"], equals: "RTO" } }, { ledgerBreakdown: { path: ["reversalPending"], equals: "CANCEL" } }] },
    take: 50,
  });
  let done = 0;
  for (const st of pending) {
    const orderId = (st as any).orderId;
    const kind = ((st.ledgerBreakdown as any)?.reversalPending as string) || "RTO";
    const order = orderId ? await prisma.order.findUnique({ where: { id: orderId } }) : null;
    if (!order) continue;
    try {
      if (kind === "CANCEL") {
        if (order.status !== OrderStatus.CANCELLED) continue;
        await settleOrderCancellation(order, "Order cancelled (refund retry)");
      } else {
        if (order.status !== OrderStatus.RETURNED) continue;
        await settleRtoReversal(order);
      }
      done++;
    } catch (e: any) {
      console.error(`[${kind} retry][ALERT] #${order.orderNumber}: ${e.message}`);
    }
  }
  return done;
}

/** Put the order's items back into stock (call exactly once, at the status transition). */
export async function restockOrderItems(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { orderNumber: true, items: true } });
  if (!order) return;
  await restockForOrder(order.orderNumber, order.items as any);
}
