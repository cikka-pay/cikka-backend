import { prisma } from "../config/prisma";
import { BbpsTxnStatus, WalletTxType } from "../generated/prisma/client";
import { walletService } from "./wallet.service";
import { createUserNotificationSafely } from "../utils/userNotifications";
import {
  REFERRAL_MIN_PAY_PAISE,
  checkoutRefOf,
  decideMallHold,
  returnDaysForPolicy,
  sharedPhoneReason,
  tierPoints,
  type MallOrderLite,
} from "./referralRules";

/**
 * Cikka Referral Program (see the T&C). No PAN / KYC step anywhere:
 *
 *  FRIEND   — new mobile number joins with the referrer's code (only before profile update, bill or
 *             order). Gets ₹50 cashback + 300 CI Points when the profile update is complete
 *             (paid by creditJoinerBonus in kyc/kycService.ts, once, idempotent).
 *  REFERRER — rewarded when the friend has BOTH completed the profile update AND made their first
 *             qualifying real-money payment (Pay bill ≥ ₹250, or a Mall purchase). The reward sits
 *             ON HOLD, then unlocks:
 *               Pay  → as soon as the payment is confirmed (Setu webhook)
 *               Mall → after delivery + the product's return window (cron: releaseDueReferralRewards)
 *             Points: 1st unlocked referral 300, 2nd 200, 3rd+ 50 (tier decided at unlock, so
 *             cancelled / returned orders never use up a tier).
 *             Failed / refunded bill, cancelled / refused / returned Mall order → reward reversed.
 *
 * Row lifecycle (referral_rewards.status):
 *   AWAITING_PROFILE → HELD → RELEASED          (REVERSED / FORFEITED can end it earlier)
 */

/** Returns the user's real referral code, generating it (same `CI` + id format as sign-up) if missing. */
export async function ensureReferralCode(userId: string): Promise<string | null> {
  if (!userId) return null;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, referralCode: true } });
  if (!u) return null;
  if (u.referralCode) return u.referralCode;
  const generated = `CI${u.id.slice(-6).toUpperCase()}`;
  const updated = await prisma.user
    .update({ where: { id: u.id }, data: { referralCode: generated }, select: { referralCode: true } })
    .catch(() => null);
  return updated?.referralCode ?? null;
}

/**
 * Extra safety check on top of "brand-new mobile number" (enforced in verifyUserOtpService): the
 * account must also have no referrer yet and no profile update, successful bill or order.
 */
export async function isReferralCodeEligible(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { referredById: true, profileCompletedAt: true },
  });
  if (!user || user.referredById || user.profileCompletedAt) return false;
  const [bills, orders] = await Promise.all([
    prisma.bbpsTransaction.count({ where: { userId, status: BbpsTxnStatus.SUCCESS } }),
    prisma.order.count({ where: { userId } }),
  ]);
  return bills === 0 && orders === 0;
}

/* ───────────────────────────── helpers ───────────────────────────── */

const ACTIVE_STATUSES = ["AWAITING_PROFILE", "HELD", "RELEASED", "FORFEITED"];

async function notifyReferrer(
  referrerId: string,
  title: string,
  body: string,
  type: string,
  extra: Record<string, unknown> = {}
) {
  await createUserNotificationSafely({
    userId: referrerId,
    category: "rewards",
    title,
    body,
    screen: "wallet",
    actionLabel: "View Wallet",
    metadata: { type, ...extra },
  }).catch(() => {});
}

/** Points shown while the reward is on hold: the tier it will get if it unlocked next. */
async function projectedPoints(referrerId: string, excludeId?: string): Promise<number> {
  const [released, held] = await Promise.all([
    prisma.referralReward.count({ where: { referrerId, status: "RELEASED" } }),
    prisma.referralReward.count({ where: { referrerId, status: "HELD", ...(excludeId ? { id: { not: excludeId } } : {}) } }),
  ]);
  return tierPoints(released + held + 1);
}

/** Clear-cut duplicate / self-referral cases only (shared mobile numbers). Address / device review is manual. */
async function detectAbuse(referrerId: string, friendId: string): Promise<string | null> {
  const [referrer, friend] = await Promise.all([
    prisma.user.findUnique({ where: { id: referrerId }, select: { phone: true, alternatePhone: true } }),
    prisma.user.findUnique({ where: { id: friendId }, select: { phone: true, alternatePhone: true } }),
  ]);
  if (!referrer || !friend) return null;
  return sharedPhoneReason(referrer, friend);
}

/* ─────────────────── 1. the friend's first qualifying payment ─────────────────── */

export interface QualifyingPayment {
  friendId: string;
  source: "PAY" | "MALL";
  /** Mall: Razorpay checkout id. Pay: "BBPS:<setu key>". */
  orderRef: string;
  amountPaise: number;
}

/**
 * The friend just made a real-money payment that may qualify (caller has already checked it was
 * successful). Creates the referrer's reward row (once per friend) and moves it forward.
 */
export async function recordQualifyingPayment(p: QualifyingPayment): Promise<void> {
  if (!p.friendId || !p.orderRef) return;
  if (p.source === "PAY" && p.amountPaise < REFERRAL_MIN_PAY_PAISE) return; // Pay needs ₹250+
  if (p.source === "MALL" && p.amountPaise <= 0) return; // CI-Points / ₹0 orders never qualify

  const friend = await prisma.user.findUnique({
    where: { id: p.friendId },
    select: { referredById: true, profileCompletedAt: true },
  });
  if (!friend?.referredById || friend.referredById === p.friendId) return;

  // Referrals paid under the old instant rule stay as they were.
  const legacy = await prisma.loyaltyLedger.findFirst({
    where: { txType: WalletTxType.EARN_REFERRAL, idempotencyKey: { startsWith: `EARN_REFERRAL:${p.friendId}` } },
    select: { id: true },
  });
  if (legacy) return;

  // One active reward per friend (a REVERSED one can be replaced by a later qualifying payment).
  const active = await prisma.referralReward.findFirst({
    where: { friendId: p.friendId, status: { in: ACTIVE_STATUSES } },
    select: { id: true },
  });
  if (active) return;

  let row;
  try {
    row = await prisma.referralReward.upsert({
      where: { friendId_orderRef: { friendId: p.friendId, orderRef: p.orderRef } },
      create: {
        referrerId: friend.referredById,
        friendId: p.friendId,
        source: p.source,
        orderRef: p.orderRef,
        amountPaise: Math.round(p.amountPaise),
        status: friend.profileCompletedAt ? "HELD" : "AWAITING_PROFILE",
        points: friend.profileCompletedAt ? await projectedPoints(friend.referredById) : 0,
      },
      // Same payment seen twice (retry / webhook replay): nothing to change.
      update: {},
    });
  } catch (e: any) {
    if (e?.code === "P2002") return;
    throw e;
  }
  if (row.status === "HELD") await progressHeldReward(row.id, true);
}

/** The friend's profile update just completed: rewards waiting on it become HELD. */
export async function onFriendProfileCompleted(friendId: string): Promise<void> {
  const waiting = await prisma.referralReward.findMany({ where: { friendId, status: "AWAITING_PROFILE" } });
  for (const row of waiting) {
    const points = await projectedPoints(row.referrerId, row.id);
    const moved = await prisma.referralReward.updateMany({
      where: { id: row.id, status: "AWAITING_PROFILE" },
      data: { status: "HELD", points },
    });
    if (moved.count === 1) await progressHeldReward(row.id, true);
  }
}

/** HELD reward: Pay unlocks now (payment already confirmed); Mall follows delivery + return window. */
async function progressHeldReward(rewardId: string, justHeld: boolean): Promise<void> {
  const row = await prisma.referralReward.findUnique({ where: { id: rewardId } });
  if (!row || row.status !== "HELD") return;

  if (row.source === "PAY") {
    await releaseReward(row.id);
    return;
  }
  const outcome = await evaluateMallReward(row.id);
  if (justHeld && outcome === "WAIT") {
    await notifyReferrer(
      row.referrerId,
      "Referral reward on hold",
      `Your friend's Cikka Mall order has put up to ${row.points} CI Points on hold. They unlock after delivery and the return window.`,
      "REFERRAL_HELD",
      { friendId: row.friendId }
    );
  }
}

/* ─────────────────────────── 2. release & tier ─────────────────────────── */

/**
 * Unlock a HELD reward: the tier is decided HERE (how many referrals this referrer has already
 * unlocked), under a per-referrer lock so two rewards unlocking together get different tiers.
 */
export async function releaseReward(rewardId: string): Promise<"released" | "skipped" | "forfeited"> {
  const row = await prisma.referralReward.findUnique({ where: { id: rewardId } });
  if (!row || row.status !== "HELD") return "skipped";

  const abuse = await detectAbuse(row.referrerId, row.friendId);
  if (abuse) {
    await forfeitReferralReward(row.id, abuse);
    return "forfeited";
  }

  let tier = 0;
  let points = 0;
  let flipped = false;
  await prisma.$transaction(async (tx) => {
    // Serialise unlocks per referrer (a no-op for other referrers).
    await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${row.referrerId}))) AS lock`;
    const cur = await tx.referralReward.findUnique({ where: { id: row.id }, select: { status: true } });
    if (!cur || cur.status !== "HELD") return;
    const released = await tx.referralReward.count({ where: { referrerId: row.referrerId, status: "RELEASED" } });
    tier = released + 1;
    points = tierPoints(tier);
    await tx.referralReward.update({
      where: { id: row.id },
      data: { status: "RELEASED", tier, points, releasedAt: new Date() },
    });
    flipped = true;
  });
  if (!flipped) return "skipped";

  try {
    await walletService.creditPoints(row.referrerId, points, WalletTxType.EARN_REFERRAL, {
      idempotencyKey: `REFERRAL_REWARD:${row.id}`,
      orderId: row.orderRef,
      description: `Referral reward (${points} CI Points) — friend's first ${row.source === "PAY" ? "bill payment" : "order"}`,
      skipNotification: true,
    });
  } catch (e: any) {
    // Couldn't credit: put it back on hold so a later run retries.
    await prisma.referralReward
      .updateMany({ where: { id: row.id, status: "RELEASED" }, data: { status: "HELD", tier: null, releasedAt: null } })
      .catch(() => {});
    console.warn(`[Referral] credit failed for reward ${row.id}: ${e?.message || e}`);
    return "skipped";
  }
  await notifyReferrer(
    row.referrerId,
    `You earned ${points} CI Points`,
    "Your friend's first payment is confirmed. Thanks for spreading the word!",
    "REFERRAL_BONUS",
    { referredUserId: row.friendId, tier }
  );
  return "released";
}

/* ──────────────────────── 3. Mall: delivery + return window ──────────────────────── */

async function loadCheckoutOrders(friendId: string, ref: string): Promise<MallOrderLite[]> {
  const orders = await prisma.order.findMany({
    where: { userId: friendId, OR: [{ orderNumber: ref }, { orderNumber: { startsWith: `${ref}-` } }] },
    select: {
      status: true,
      deliveredAt: true,
      returns: { select: { status: true } },
      items: { select: { product: { select: { returnPolicy: true } } } },
    },
  });
  return orders.map((o: any) => ({
    status: String(o.status),
    deliveredAt: o.deliveredAt ?? null,
    returned: (o.returns || []).some((r: any) => r.status === "APPROVED" || r.status === "REFUNDED"),
    returnDays: o.items?.length ? Math.max(...o.items.map((i: any) => returnDaysForPolicy(i.product?.returnPolicy))) : 7,
  }));
}

/** Apply the Mall hold rule to one reward. Returns what happened. */
async function evaluateMallReward(rewardId: string): Promise<"RELEASE" | "WAIT" | "VOID" | "SKIP"> {
  const row = await prisma.referralReward.findUnique({ where: { id: rewardId } });
  if (!row || row.source !== "MALL" || (row.status !== "HELD" && row.status !== "AWAITING_PROFILE")) return "SKIP";

  const decision = decideMallHold(await loadCheckoutOrders(row.friendId, row.orderRef));
  if (decision.action === "VOID") {
    await voidReferralReward(row.id, decision.reason);
    return "VOID";
  }
  if (decision.action === "WAIT") {
    const next = decision.unlockAfter;
    if (next && row.unlockAfter?.getTime() !== next.getTime()) {
      await prisma.referralReward.update({ where: { id: row.id }, data: { unlockAfter: next } }).catch(() => {});
    }
    return "WAIT";
  }
  // RELEASE — only once the friend's profile update is done too.
  if (row.status === "HELD") await releaseReward(row.id);
  return "RELEASE";
}

/** Scheduled job: unlock Mall rewards whose return window ended; void ones whose orders didn't stand. */
export async function releaseDueReferralRewards(): Promise<{ checked: number }> {
  const rows = await prisma.referralReward.findMany({
    where: { status: { in: ["HELD", "AWAITING_PROFILE"] } },
    select: { id: true, source: true, status: true },
    orderBy: { createdAt: "asc" },
    take: 300,
  });
  for (const r of rows) {
    try {
      if (r.source === "MALL") await evaluateMallReward(r.id);
      else if (r.status === "HELD") await releaseReward(r.id); // Pay: normally released already; retry stragglers
    } catch (e: any) {
      console.warn(`[Referral cron] reward ${r.id} failed: ${e?.message || e}`);
    }
  }
  return { checked: rows.length };
}

/** A friend's Mall order changed (cancelled / returned): re-check that checkout's reward right away. */
export async function reevaluateMallReferralForOrder(order: { userId: string | null; orderNumber: string }): Promise<void> {
  if (!order.userId) return;
  const rows = await prisma.referralReward.findMany({
    where: {
      friendId: order.userId,
      source: "MALL",
      orderRef: checkoutRefOf(order.orderNumber),
      status: { in: ["HELD", "AWAITING_PROFILE"] },
    },
    select: { id: true },
  });
  for (const r of rows) await evaluateMallReward(r.id);
}

/* ─────────────────────────── 4. reverse / forfeit ─────────────────────────── */

/**
 * Cancel a reward: held / waiting ones simply never pay (no tier used). If it was already unlocked
 * (a bill refunded after settlement), take back what's left of the points.
 */
export async function voidReferralReward(rewardId: string, reason: string): Promise<void> {
  const row = await prisma.referralReward.findUnique({ where: { id: rewardId } });
  if (!row) return;

  if (row.status === "AWAITING_PROFILE" || row.status === "HELD") {
    const moved = await prisma.referralReward.updateMany({
      where: { id: row.id, status: { in: ["AWAITING_PROFILE", "HELD"] } },
      data: { status: "REVERSED", reversedAt: new Date(), reason },
    });
    if (moved.count === 1 && row.status === "HELD") {
      await notifyReferrer(
        row.referrerId,
        "Referral reward cancelled",
        "Your friend's payment didn't go through, so the CI Points on hold were released back. They don't use up a referral tier.",
        "REFERRAL_REVERSED",
        { friendId: row.friendId }
      );
    }
    return;
  }

  if (row.status === "RELEASED") {
    const balance = await walletService.getBalance(row.referrerId).catch(() => null);
    const take = Math.min(row.points, Math.max(0, Number(balance?.ciPoints ?? 0)));
    if (take > 0) {
      await walletService.debitPoints(row.referrerId, take, WalletTxType.DEBIT_REFUND, {
        idempotencyKey: `REVERSE_REFERRAL_REWARD:${row.id}`,
        description: "Referral reward reversed: your friend's payment was refunded",
      });
    }
    if (take < row.points) {
      console.warn(`[Referral] reversal shortfall for referrer ${row.referrerId}: took ${take}/${row.points}`);
    }
    await prisma.referralReward.update({
      where: { id: row.id },
      data: { status: "REVERSED", reversedAt: new Date(), reason },
    });
    await notifyReferrer(
      row.referrerId,
      "Referral reward reversed",
      "Your friend's payment was refunded, so the referral CI Points were taken back.",
      "REFERRAL_REVERSED",
      { friendId: row.friendId }
    );
  }
}

/** Abuse / T&C violation: the reward is forfeited and never pays (admin action or automatic checks). */
export async function forfeitReferralReward(rewardId: string, reason: string): Promise<void> {
  const row = await prisma.referralReward.findUnique({ where: { id: rewardId } });
  if (!row || row.status === "FORFEITED") return;
  if (row.status === "RELEASED") await voidReferralReward(rewardId, reason); // takes back what's left
  await prisma.referralReward.update({
    where: { id: rewardId },
    data: { status: "FORFEITED", reason, reversedAt: new Date() },
  });
}

/** A bill payment was refunded after the fact: cancel the reward that payment created. */
export async function onBbpsRefunded(friendId: string | null | undefined, bbpsKeys: string[]): Promise<void> {
  if (!friendId || bbpsKeys.length === 0) return;
  const rows = await prisma.referralReward.findMany({
    where: { friendId, source: "PAY", orderRef: { in: bbpsKeys.map((k) => `BBPS:${k}`) } },
    select: { id: true },
  });
  for (const r of rows) await voidReferralReward(r.id, "Bill payment refunded");
}

/* ───────────────────────────── wallet display ───────────────────────────── */

/** CI Points currently ON HOLD for this referrer (shown in the Rewards Wallet, not spendable). */
export async function getHeldReferralPoints(userId: string): Promise<number> {
  try {
    const agg = await prisma.referralReward.aggregate({
      where: { referrerId: userId, status: "HELD" },
      _sum: { points: true },
    });
    return agg._sum.points ?? 0;
  } catch (e: any) {
    console.warn(`[Referral] held points lookup failed for ${userId}: ${e?.message}`);
    return 0;
  }
}
