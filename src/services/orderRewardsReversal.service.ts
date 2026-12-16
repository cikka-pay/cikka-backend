/**
 * Takes back the rewards a Cikka Mall purchase earned when that order is cancelled or returned
 * (returns pass a `returnId` and the refunded fraction, so partial returns reverse only their part).
 *
 * A verified Mall payment credits rewards ONCE per Razorpay order (jobs/handlers/reward-credit.handler.ts):
 *   EARN_ORDER:<rzpOrderId>        CI Points
 *   EARN_BOOST:ORDER:<rzpOrderId>  one-time profile-completion boost on those points
 *   EARN_CASHBACK:<rzpOrderId>     cashback
 * One payment can create several orders (one per seller): `<rzpOrderId>` or `<rzpOrderId>-1`, `-2`, …
 * Cancelling one of them reverses only that order's share (by order value).
 *
 * Idempotent: every reversal has its own key per cancelled order. If the buyer already spent the
 * rewards, we take back what is left (the wallet can't go negative) and log the shortfall.
 */
import { prisma } from "../config/prisma";
import { OrderStatus, WalletTxType } from "../generated/prisma/client";
import { walletService } from "./wallet.service";

/** Razorpay order id a Mall order belongs to (strips the per-seller `-N` suffix). */
export function paymentOrderIdOf(orderNumber: string): string {
  return orderNumber.replace(/-\d+$/, "");
}

async function shareOfPayment(order: { id: string; orderNumber: string; totalAmount: any }, rzpOrderId: string) {
  const siblings = await prisma.order.findMany({
    where: { OR: [{ orderNumber: rzpOrderId }, { orderNumber: { startsWith: `${rzpOrderId}-` } }] },
    select: { id: true, totalAmount: true },
  });
  const total = siblings.reduce((sum, o) => sum + Number(o.totalAmount || 0), 0);
  if (siblings.length <= 1 || total <= 0) return 1;
  return Math.min(1, Number(order.totalAmount || 0) / total);
}

export async function reverseMallPurchaseRewards(
  order: {
    id: string;
    orderNumber: string;
    userId: string | null;
    totalAmount: any;
  },
  opts: {
    /** Set for returns: each return reverses only its own part and has its own idempotency keys. */
    returnId?: string;
    /** Part of this order being refunded (refund amount ÷ order total). Default 1 = whole order. */
    fraction?: number;
  } = {}
): Promise<{ pointsReversed: number; cashbackReversed: number }> {
  const result = { pointsReversed: 0, cashbackReversed: 0 };
  // Rewards Store orders spend points; they never earn purchase rewards.
  if (!order.userId || order.orderNumber.startsWith("ORD-RW-")) return result;

  const rzpOrderId = paymentOrderIdOf(order.orderNumber);
  const earned = await prisma.loyaltyLedger.findMany({
    where: {
      userId: order.userId,
      idempotencyKey: {
        in: [
          `${WalletTxType.EARN_ORDER}:${rzpOrderId}`,
          `EARN_BOOST:ORDER:${rzpOrderId}`,
          `${WalletTxType.EARN_CASHBACK}:${rzpOrderId}`,
        ],
      },
    },
    select: { idempotencyKey: true, pointsDelta: true, cashPaiseDelta: true },
  });
  if (earned.length === 0) return result;

  const fraction = Math.min(1, Math.max(0, Number.isFinite(opts.fraction as number) ? Number(opts.fraction) : 1));
  if (fraction <= 0) return result;
  const share = (await shareOfPayment(order, rzpOrderId)) * fraction;

  for (const entry of earned) {
    const key = opts.returnId
      ? `REVERSE_ON_RETURN:${opts.returnId}:${entry.idempotencyKey}`
      : `REVERSE_ON_CANCEL:${order.id}:${entry.idempotencyKey}`;
    const already = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
    if (already) continue;

    const balance = await walletService.getBalance(order.userId);
    const description = opts.returnId
      ? `Order #${order.orderNumber} returned • rewards reversed`
      : `Order #${order.orderNumber} cancelled • rewards reversed`;

    if (entry.pointsDelta > 0) {
      const due = Math.round(entry.pointsDelta * share);
      const take = Math.min(due, Math.max(0, balance.ciPoints));
      if (due > take) {
        console.warn(`[RewardsReversal] #${order.orderNumber}: ${due - take} CI Points already spent, reversing ${take}.`);
      }
      if (take > 0) {
        await walletService.debitPoints(order.userId, take, WalletTxType.DEBIT_REFUND, {
          idempotencyKey: key,
          orderId: order.orderNumber,
          description,
        });
        result.pointsReversed += take;
      }
    } else if (entry.cashPaiseDelta > 0) {
      const due = Math.round(entry.cashPaiseDelta * share);
      const take = Math.min(due, Math.max(0, balance.cashPaise));
      if (due > take) {
        console.warn(`[RewardsReversal] #${order.orderNumber}: ₹${((due - take) / 100).toFixed(2)} cashback already spent, reversing ₹${(take / 100).toFixed(2)}.`);
      }
      if (take > 0) {
        await walletService.debitCash(order.userId, take, WalletTxType.DEBIT_REFUND, {
          idempotencyKey: key,
          orderId: order.orderNumber,
          description,
        });
        result.cashbackReversed += take / 100;
      }
    }
  }
  return result;
}

/**
 * Share of a payment's rewards that should still be credited, given orders cancelled BEFORE the
 * reward job ran (e.g. cancelled within seconds). 0 = everything cancelled, 1 = nothing cancelled.
 */
export async function activeShareOfPayment(rzpOrderId: string): Promise<number> {
  const siblings = await prisma.order.findMany({
    where: { OR: [{ orderNumber: rzpOrderId }, { orderNumber: { startsWith: `${rzpOrderId}-` } }] },
    select: { status: true, totalAmount: true },
  });
  if (siblings.length === 0) return 1;
  const total = siblings.reduce((sum, o) => sum + Number(o.totalAmount || 0), 0);
  const active = siblings
    .filter((o) => o.status !== OrderStatus.CANCELLED)
    .reduce((sum, o) => sum + Number(o.totalAmount || 0), 0);
  if (total <= 0) return siblings.every((o) => o.status === OrderStatus.CANCELLED) ? 0 : 1;
  return active / total;
}
