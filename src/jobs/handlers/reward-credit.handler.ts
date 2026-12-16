import { walletService } from "../../services/wallet.service";
import { applyRewardBoost } from "../../services/profileCompletion.service";
import { WalletTxType } from "../../generated/prisma/client";
import { activeShareOfPayment } from "../../services/orderRewardsReversal.service";
import { recordOrderRewardGrants } from "../../services/orderRewardLock.service";
import type { JobHandler } from "../../lib/jobs";
import type { CikkaPayload } from "../definitions";

/**
 * Credits Cikka Mall purchase rewards to the buyer's wallet.
 *
 * Idempotent: ledger keys are `EARN_ORDER:<razorpayOrderId>` and
 * `EARN_CASHBACK:<razorpayOrderId>` — the same format `/api/wallet/earn-*`
 * derives from `order_id`, so a retried job (or a client that also calls those
 * endpoints with the same order id) never double-credits.
 */
export const rewardCreditHandler: JobHandler<CikkaPayload<"reward.credit">> = async (p) => {
  const opts = { orderId: p.razorpayOrderId, razorpayPaymentId: p.razorpayPaymentId };

  // Orders cancelled before this job ran earn nothing (partially cancelled payments earn their share).
  const share = await activeShareOfPayment(p.razorpayOrderId);
  if (share <= 0) return;
  p = { ...p, ciPoints: Math.round(p.ciPoints * share), cashbackRupees: Math.round(p.cashbackRupees * share * 100) / 100 };

  let grantedPoints = 0;
  if (p.ciPoints > 0) {
    await walletService.creditPoints(p.userId, p.ciPoints, WalletTxType.EARN_ORDER, {
      ...opts,
      description: `CI Points for Cikka Mall order ${p.razorpayOrderId}`,
      idempotencyKey: `${WalletTxType.EARN_ORDER}:${p.razorpayOrderId}`,
    });
    // One-time profile-completion boost (no-op unless the user has an unused boost).
    const boost = await applyRewardBoost(p.userId, p.ciPoints, `ORDER:${p.razorpayOrderId}`, `Cikka Mall order ${p.razorpayOrderId}`);
    grantedPoints = p.ciPoints + (Number(boost) || 0);
  }

  const cashbackPaise = Math.round(p.cashbackRupees * 100);
  if (cashbackPaise > 0) {
    await walletService.creditCash(p.userId, cashbackPaise, WalletTxType.EARN_CASHBACK, {
      ...opts,
      description: `₹${(cashbackPaise / 100).toFixed(2)} cashback for Cikka Mall order ${p.razorpayOrderId}`,
      idempotencyKey: `${WalletTxType.EARN_CASHBACK}:${p.razorpayOrderId}`,
    });
  }

  // Per-order tracking for the Reward Sovereignty Lock (idempotent: existing grants are untouched).
  // A failure rethrows so the queue retries this (idempotent) job.
  await recordOrderRewardGrants({
    userId: p.userId,
    razorpayOrderId: p.razorpayOrderId,
    points: grantedPoints,
    cashPaise: cashbackPaise,
  });
};
