/**
 * Takes back the rewards a Cikka Mall purchase earned when that order is cancelled.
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
import { applyEntryTx, walletService } from "./wallet.service";
import { releaseGrantOnReversal, releaseGrantPortion } from "./orderRewardLock.service";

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

export interface RewardsReversalResult {
  pointsReversed: number;
  cashbackReversed: number;
  /** Flag 58: value that could not be recovered (wallet too low). Recorded on the order's grant. */
  pointsShortfall: number;
  cashShortfallPaise: number;
}

/**
 * `reversalKey` makes every ledger entry idempotent per reversal (the return id for returns, the
 * order id for cancel / RTO).
 */
export async function reverseMallPurchaseRewards(
  order: {
    id: string;
    orderNumber: string;
    userId: string | null;
    totalAmount: any;
  },
  reversalKey: string = order.id,
  /** Per-item return: take back only num/den of the grant (returned value / value not yet returned). Idempotent per returnId. */
  opts: { portion?: { num: number; den: number; returnId: string; legacyFraction?: number } } = {}
): Promise<RewardsReversalResult> {
  const portion = opts.portion;
  const result: RewardsReversalResult = { pointsReversed: 0, cashbackReversed: 0, pointsShortfall: 0, cashShortfallPaise: 0 };
  // Rewards Store orders spend points; they never earn purchase rewards.
  if (!order.userId || order.orderNumber.startsWith("ORD-RW-")) return result;
  const userId = order.userId;

  // Preferred path: this order's own reward grant. Release it and claw back exactly what is untouched
  // (what the user already withdrew to Main is theirs). One DB transaction, idempotent via the grant status.
  const grant = await prisma.orderRewardGrant.findUnique({ where: { orderId: order.id }, select: { id: true } });
  if (grant) {
    const description = `Order #${order.orderNumber} reversed • rewards reversed`;
    const out = await prisma.$transaction(async (tx) => {
      const r = { pts: 0, cash: 0, ptsShort: 0, cashShort: 0 };
      let rel: { points: number; cashPaise: number };
      if (portion) {
        // Marker first: a re-run of the same return is a no-op (grant fields were already reduced in that committed tx).
        const claim = await tx.return.updateMany({ where: { id: portion.returnId, rewardsReversedAt: null }, data: { rewardsReversedAt: new Date() } });
        if (claim.count === 0) return r;
        rel = await releaseGrantPortion(order.id, portion.num, portion.den, tx);
      } else {
        rel = await releaseGrantOnReversal(order.id, tx);
      }
      if (rel.points <= 0 && rel.cashPaise <= 0) return r;
      const w = await tx.userWallet.findUnique({ where: { userId } });
      r.pts = Math.min(rel.points, Math.max(0, w?.ciPoints ?? 0));
      r.cash = Math.min(rel.cashPaise, Math.max(0, w?.cashPaise ?? 0));
      r.ptsShort = rel.points - r.pts;
      r.cashShort = rel.cashPaise - r.cash;
      if (r.pts > 0) {
        await applyEntryTx(tx, {
          userId, txType: WalletTxType.DEBIT_REFUND, pointsDelta: -r.pts, orderId: order.orderNumber, description,
          idempotencyKey: `REWARD_CLAWBACK_PTS:${reversalKey}`,
        });
      }
      if (r.cash > 0) {
        await applyEntryTx(tx, {
          userId, txType: WalletTxType.DEBIT_REFUND, cashPaiseDelta: -r.cash, orderId: order.orderNumber, description,
          idempotencyKey: `REWARD_CLAWBACK_CASH:${reversalKey}`,
        });
      }
      if (r.ptsShort > 0 || r.cashShort > 0) {
        await tx.orderRewardGrant.update({
          where: { orderId: order.id },
          data: { ptsUnrecovered: { increment: r.ptsShort }, cashPaiseUnrecovered: { increment: r.cashShort } },
        });
      }
      return r;
    });
    result.pointsReversed = out.pts;
    result.cashbackReversed = out.cash / 100;
    result.pointsShortfall = out.ptsShort;
    result.cashShortfallPaise = out.cashShort;
    if (out.ptsShort > 0 || out.cashShort > 0) {
      console.error(
        `[RewardsReversal][ALERT] #${order.orderNumber} user=${userId}: clawback shortfall recorded on grant (points=${out.ptsShort}, cash=₹${(out.cashShort / 100).toFixed(2)}). Refund NOT blocked.`
      );
    }
    return result;
  }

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

  const share = (await shareOfPayment(order, rzpOrderId)) * (portion ? Math.min(1, Math.max(0, portion.legacyFraction ?? portion.num / portion.den)) : 1);

  for (const entry of earned) {
    const key = `REVERSE_ON_CANCEL:${reversalKey}:${entry.idempotencyKey}`;
    const already = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
    if (already) continue;

    const balance = await walletService.getBalance(order.userId);
    const description = `Order #${order.orderNumber} cancelled • rewards reversed`;

    if (entry.pointsDelta > 0) {
      const due = Math.round(entry.pointsDelta * share);
      const take = Math.min(due, Math.max(0, balance.ciPoints));
      if (due > take) {
        result.pointsShortfall += due - take;
        console.error(`[RewardsReversal][ALERT] #${order.orderNumber}: ${due - take} CI Points unrecovered (legacy order without grant), reversing ${take}.`);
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
        result.cashShortfallPaise += due - take;
        console.error(`[RewardsReversal][ALERT] #${order.orderNumber}: ₹${((due - take) / 100).toFixed(2)} cashback unrecovered (legacy order without grant), reversing ₹${(take / 100).toFixed(2)}.`);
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
