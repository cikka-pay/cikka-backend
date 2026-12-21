/**
 * Payment intents: one row per Razorpay order created for a Mall checkout or a C-Cart fee.
 *
 * Problem this solves: the buyer pays, then the app dies (or loses network) before verify-payment /
 * confirm-redemption runs, so money is captured and no order exists. The reconcile sweep finds those
 * payments and refunds them exactly once. It never creates orders from partial data.
 */
import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { razorpayService } from "./razorpay.service";
import { issueRefundOnce } from "./refundClaim.service";
import { restoreMallCashbackForRazorpayOrder } from "./mallCashback.service";
import { walletService } from "./wallet.service";
import { WalletTxType } from "../generated/prisma/client";

export type IntentKind = "MALL" | "CCART";

/** Wait this long after the intent was created before treating a paid, order-less payment as orphaned. */
export const ORPHAN_AFTER_MINUTES = 20;
/** Stop polling Razorpay for an intent after this long. */
const GIVE_UP_AFTER_HOURS = 72;

/** Best effort: never breaks checkout. */
export async function recordPaymentIntent(p: {
  razorpayOrderId?: string | null;
  userId?: string | null;
  kind: IntentKind;
  amountPaise: number;
  meta?: Record<string, any>;
}): Promise<void> {
  if (!p.razorpayOrderId || !/^order_/.test(p.razorpayOrderId) || !(p.amountPaise > 0)) return;
  try {
    await prisma.paymentIntent.upsert({
      where: { razorpayOrderId: p.razorpayOrderId },
      create: {
        razorpayOrderId: p.razorpayOrderId,
        userId: p.userId || null,
        kind: p.kind,
        amountPaise: Math.round(p.amountPaise),
        meta: (p.meta as any) ?? undefined,
      },
      update: {},
    });
  } catch (e: any) {
    console.error(`[PaymentIntent] could not record ${p.razorpayOrderId}: ${e?.message}`);
  }
}

/** True when the payment already produced an order / settlement (the normal, healthy outcome). */
async function isFulfilled(
  razorpayOrderId: string,
  paymentId?: string | null,
  intent?: { kind: string; userId: string | null; createdAt: Date }
): Promise<boolean> {
  const orders = await prisma.order.count({ where: { orderNumber: { startsWith: razorpayOrderId } } });
  if (orders > 0) return true;
  if (paymentId) {
    const settlements = await prisma.settlement.count({ where: { razorpayPaymentId: paymentId } });
    if (settlements > 0) return true;
  }
  // C-Cart orders carry their own ORD-RW- number (no Razorpay order id in it): treat the redemption as fulfilled when
  // the points were taken for this Razorpay order AND this user got a points-redemption order since the intent began.
  if (intent?.kind === "CCART" && intent.userId) {
    const debit = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `REDEEM_REWARD:${razorpayOrderId}` } }).catch(() => null);
    if (debit) {
      const o = await prisma.order.count({
        where: { userId: intent.userId, isPointsRedemption: true, createdAt: { gte: intent.createdAt } },
      });
      if (o > 0) return true;
    }
  }
  return false;
}

export type ReconcileDecision =
  | { action: "SKIP_YOUNG" }
  | { action: "MARK_FULFILLED" }
  | { action: "MARK_FAILED" }
  | { action: "WAIT" }
  | { action: "REFUND"; paymentId: string };

/**
 * Pure decision used by the sweep (unit tested). Inputs are facts already looked up:
 *  - ageMinutes: age of the intent
 *  - fulfilled: an order / settlement exists for it
 *  - paid: Razorpay shows a payment on the order; captured: that payment is captured (not just authorized)
 */
export function decideReconcile(i: {
  ageMinutes: number;
  fulfilled: boolean;
  paymentId?: string | null;
  paid: boolean;
  captured: boolean;
  failedOnly: boolean;
}): ReconcileDecision {
  if (i.fulfilled) return { action: "MARK_FULFILLED" };
  if (i.ageMinutes < ORPHAN_AFTER_MINUTES) return { action: "SKIP_YOUNG" };
  if (i.paid && i.captured && i.paymentId) return { action: "REFUND", paymentId: i.paymentId };
  if (i.paid) return { action: "WAIT" }; // authorized only: Razorpay auto-voids it, a refund is not valid yet
  if (i.failedOnly || i.ageMinutes > GIVE_UP_AFTER_HOURS * 60) return { action: "MARK_FAILED" };
  return { action: "WAIT" };
}

const CCART_FEE_REFUND_KEY = (rzp: string) => `CCART_FAIL:${rzp}`;

export async function reconcilePaymentIntents(now = new Date()) {
  const summary = { checked: 0, fulfilled: 0, refunded: 0, failed: 0, waiting: 0, errors: 0 };
  // Fake dev payments cannot be verified against Razorpay: this sweep is for real money only.
  if (!config.isProduction) return summary;

  const rows = await prisma.paymentIntent.findMany({
    where: {
      status: "CREATED",
      createdAt: { lte: new Date(now.getTime() - ORPHAN_AFTER_MINUTES * 60_000) },
    },
    orderBy: { createdAt: "asc" },
    take: 40,
  });

  for (const row of rows) {
    summary.checked++;
    try {
      const ageMinutes = (now.getTime() - row.createdAt.getTime()) / 60_000;
      const rzp = row.razorpayOrderId;
      const status = await razorpayService.getOrderPaymentStatus(rzp).catch(() => null);
      if (!status) { summary.waiting++; continue; }
      const paymentId = status.status === "paid" ? status.razorpay_payment_id : row.razorpayPaymentId;
      const fulfilled = await isFulfilled(rzp, paymentId, row);
      let captured = false;
      if (status.status === "paid" && !fulfilled && paymentId) {
        const v = await razorpayService.fetchVerifiedPayment(rzp, paymentId).catch(() => null);
        captured = v?.status === "captured";
      }
      const d = decideReconcile({
        ageMinutes,
        fulfilled,
        paymentId,
        paid: status.status === "paid",
        captured,
        failedOnly: status.status === "failed",
      });

      if (d.action === "MARK_FULFILLED") {
        await prisma.paymentIntent.update({ where: { id: row.id }, data: { status: "FULFILLED", razorpayPaymentId: paymentId || undefined, resolvedAt: now } });
        summary.fulfilled++;
      } else if (d.action === "MARK_FAILED") {
        await prisma.paymentIntent.update({ where: { id: row.id }, data: { status: "FAILED", resolvedAt: now } });
        summary.failed++;
      } else if (d.action === "REFUND") {
        // Last look right before moving money: still no order for it.
        if (await isFulfilled(rzp, d.paymentId, row)) {
          await prisma.paymentIntent.update({ where: { id: row.id }, data: { status: "FULFILLED", resolvedAt: now } });
          summary.fulfilled++;
          continue;
        }
        const r = await issueRefundOnce({
          paymentId: d.paymentId,
          amountPaise: row.amountPaise,
          reversalKey: row.kind === "CCART" ? CCART_FEE_REFUND_KEY(rzp) : `RECON:${rzp}`,
          reason: "Payment captured but the order was not completed",
        });
        if (!r.success) {
          summary.errors++;
          console.error(`[PaymentIntent][ALERT] refund of orphaned payment ${d.paymentId} (order ${rzp}) failed: ${r.error}. Will retry.`);
          continue;
        }
        // Give back what was reserved for this checkout.
        if (row.kind === "MALL") {
          await restoreMallCashbackForRazorpayOrder(rzp, row.userId).catch((e: any) =>
            console.error(`[PaymentIntent][ALERT] cashback restore failed for ${rzp}: ${e?.message}`)
          );
        } else if (row.userId) {
          const debit = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `REDEEM_REWARD:${rzp}` } }).catch(() => null);
          const points = Math.abs(Number((debit as any)?.pointsDelta || 0));
          if (debit && points > 0) {
            await walletService
              .creditPoints(row.userId, points, WalletTxType.EARN_ADMIN, {
                idempotencyKey: `REDEEM_REWARD_REFUND:${rzp}`,
                description: "Rewards Store redemption was not completed. Points restored",
                pool: "MAIN",
              })
              .catch((e: any) => console.error(`[PaymentIntent][ALERT] could not restore ${points} pts for ${rzp}: ${e?.message}`));
          }
        }
        await prisma.paymentIntent.update({ where: { id: row.id }, data: { status: "REFUNDED", razorpayPaymentId: d.paymentId, resolvedAt: now } });
        summary.refunded++;
        console.error(`[PaymentIntent][ALERT] refunded orphaned payment ${d.paymentId} (order ${rzp}, Rs${row.amountPaise / 100}, ${row.kind}).`);
      } else {
        summary.waiting++;
      }
    } catch (e: any) {
      summary.errors++;
      console.error(`[PaymentIntent] reconcile error for ${row.razorpayOrderId}: ${e?.message}`);
    }
  }
  return summary;
}
