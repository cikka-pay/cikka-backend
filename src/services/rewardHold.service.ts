import { triggerReferralSafely } from "./referral.service";
import { BbpsTxnStatus } from "../generated/prisma/client";
import { prisma } from "../config/prisma";
import { previewBbpsReward } from "./billpayRewards.service";
import { getHeldReferralPoints } from "./referral.service";

/**
 * Rewards Wallet hold (spec §5, zero fraud loss).
 *
 * Right after a bill payment the app asks for a hold: the rewards this payment would earn are shown
 * in the wallet total straight away, but they live only in `reward_holds`, never in UserWallet, so
 * they can't be withdrawn or spent. Older balance is untouched and stays fully usable.
 *   - Setu success webhook → the normal ledger credit is written, then the hold is RELEASED.
 *   - Setu failure / refund → the hold is VOIDED; nothing was ever credited, so Cikka loses ₹0.
 *   - No webhook before expiresAt → the hold simply stops counting.
 */

export const REWARD_HOLD_TTL_MS = 30 * 60 * 1000;
/** A hold whose BBPS transaction is still non-final keeps being extended, up to this age. */
export const REWARD_HOLD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_HOLDS = 5;
const MAX_HOLD_AMOUNT_RUPEES = 500_000;

export interface HeldTotals {
  heldPoints: number;
  heldCashPaise: number;
}

export interface CreateHoldResult {
  status: "HELD" | "CONFIRMED" | "NONE";
  points: number;
  cashPaise: number;
  showPopup: boolean;
  /** Set when status is NONE for a reason the client should surface. */
  reason?: "MAX_ACTIVE_HOLDS";
}

const activeWhere = (userId: string) => ({
  userId,
  status: "HELD" as const,
  expiresAt: { gt: new Date() },
});

/** Sum of the user's live holds (display only). */
export async function getHeldTotals(userId: string): Promise<HeldTotals> {
  const db = prisma as any;
  // Referral rewards on hold (friend's Mall order still in transit / inside its return window).
  const heldReferralPoints = await getHeldReferralPoints(userId);
  if (!db.rewardHold) return { heldPoints: heldReferralPoints, heldCashPaise: 0 };
  try {
    await refreshExpiredHolds(userId);
    const agg = await db.rewardHold.aggregate({
      where: activeWhere(userId),
      _sum: { points: true, cashPaise: true },
    });
    return {
      heldPoints: (agg?._sum?.points ?? 0) + heldReferralPoints,
      heldCashPaise: agg?._sum?.cashPaise ?? 0,
    };
  } catch (e: any) {
    console.warn(`[RewardHold] getHeldTotals failed for ${userId}: ${e?.message}`);
    return { heldPoints: heldReferralPoints, heldCashPaise: 0 };
  }
}

/**
 * A hold must not vanish at the 30-minute TTL while its payment is still non-final (the webhook can
 * be late): extend it while the BBPS transaction is PENDING (max age 24h), and settle it if the
 * transaction already reached a final state.
 */
async function refreshExpiredHolds(userId: string): Promise<void> {
  const db = prisma as any;
  if (typeof db.rewardHold?.findMany !== "function") return;
  const expired = await db.rewardHold.findMany({
    where: { userId, status: "HELD", expiresAt: { lte: new Date() } },
  });
  for (const h of expired) {
    const txn = await prisma.bbpsTransaction.findFirst({
      where: {
        userId,
        OR: [...(h.setuOrderId ? [{ setuOrderId: h.setuOrderId }] : []), { sessionId: h.sessionId }],
      },
      orderBy: { updatedAt: "desc" },
    });
    if (txn && txn.status === BbpsTxnStatus.PENDING && Date.now() - new Date(h.createdAt).getTime() < REWARD_HOLD_MAX_AGE_MS) {
      await db.rewardHold.updateMany({
        where: { id: h.id, status: "HELD" },
        data: { expiresAt: new Date(Date.now() + REWARD_HOLD_TTL_MS) },
      });
    } else if (txn && txn.status !== BbpsTxnStatus.PENDING) {
      await resolveBbpsRewardHold(userId, h.sessionId, txn.status, h.setuOrderId);
    }
  }
}

/** Create (once per Setu session) the hold for a payment the app just saw succeed. */
export async function createBbpsRewardHold(
  userId: string,
  /** Only `sessionId` is used; amount / biller / category come from the server-side BbpsTransaction. */
  input: {
    sessionId: string;
    amount?: number;
    billerName?: string | null;
    category?: string | null;
    billerId?: string | null;
    mobileNumber?: string | null;
  }
): Promise<CreateHoldResult> {
  const none: CreateHoldResult = { status: "NONE", points: 0, cashPaise: 0, showPopup: false };
  if (!input.sessionId) return none;

  // Setu already answered for this session → report the real outcome, no hold needed.
  const settled = await prisma.bbpsTransaction.findFirst({
    where: { userId, sessionId: input.sessionId },
    orderBy: { updatedAt: "desc" },
  });
  if (settled && settled.status !== BbpsTxnStatus.PENDING) {
    if (settled.status !== BbpsTxnStatus.SUCCESS) return none;
    const points = settled.rewardPoints ?? 0;
    const cashPaise = settled.rewardCashbackPaise ?? 0;
    return { status: "CONFIRMED", points, cashPaise, showPopup: points > 0 || cashPaise > 0 };
  }

  const existing = await prisma.rewardHold.findUnique({
    where: { userId_sessionId: { userId, sessionId: input.sessionId } },
  });
  if (existing) {
    if (existing.status === "VOIDED") return none;
    return {
      status: existing.status === "RELEASED" ? "CONFIRMED" : "HELD",
      points: existing.points,
      cashPaise: existing.cashPaise,
      showPopup: existing.points > 0 || existing.cashPaise > 0,
    };
  }

  // A hold is only created from a pending BBPS transaction that already exists server-side for this
  // session (never from what the client claims).
  if (!settled) return none;
  // Referral: a payment in flight creates the referrer's HELD reward (released on Setu SUCCESS).
  await triggerReferralSafely(userId, {
    type: "BBPS",
    ref: input.sessionId,
    amountRupees: settled.billAmount == null ? null : Number(settled.billAmount), // billAmount only (never fees)
  });
  const amount = Number(settled.billAmount ?? settled.amountPaid ?? 0);
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_HOLD_AMOUNT_RUPEES) return none;

  // Bound what an unconfirmed claim can show.
  const active = await prisma.rewardHold.count({ where: activeWhere(userId) });
  if (active >= MAX_ACTIVE_HOLDS) return { ...none, reason: "MAX_ACTIVE_HOLDS" };

  const d = await previewBbpsReward({
    userId,
    amount,
    category: settled.category,
    billerName: settled.billerName,
    billerId: settled.billerId,
    mobileNumber: settled.mobileNumber,
    previewKey: `SESSION:${input.sessionId}`,
  });
  if (d.points <= 0 && d.cashbackPaise <= 0) return none;

  try {
    await prisma.rewardHold.create({
      data: {
        userId,
        sessionId: input.sessionId,
        points: d.points,
        cashPaise: d.cashbackPaise,
        amountPaise: Math.round(amount * 100),
        billerName: settled.billerName ?? null,
        setuOrderId: settled.setuOrderId ?? null,
        tier: d.tier,
        expiresAt: new Date(Date.now() + REWARD_HOLD_TTL_MS),
      },
    });
  } catch (e: any) {
    // Concurrent request for the same session already created it.
    if (e?.code !== "P2002") throw e;
  }
  return { status: "HELD", points: d.points, cashPaise: d.cashbackPaise, showPopup: true };
}

/** Webhook outcome for a session: SUCCESS releases the hold, FAILED / REFUNDED voids it. */
export async function resolveBbpsRewardHold(
  userId: string | null | undefined,
  sessionId: string | null | undefined,
  status: BbpsTxnStatus,
  setuOrderId?: string | null,
  /** Pass a transaction client to resolve atomically with the credit. */
  client?: any,
  /** Holds created with only a refId (no session / order id) are matched on it. */
  refId?: string | null
): Promise<void> {
  if (!userId || (!sessionId && !setuOrderId && !refId)) return;
  const db = (client ?? prisma) as any;
  if (!db.rewardHold) return;
  let next: "RELEASED" | "VOIDED" | null = null;
  if (status === BbpsTxnStatus.SUCCESS) next = "RELEASED";
  else if (status === BbpsTxnStatus.FAILED || status === BbpsTxnStatus.REFUNDED) next = "VOIDED";
  if (!next) return;
  await db.rewardHold.updateMany({
    where: {
      userId,
      status: "HELD",
      // Prefer the Setu orderId; the session id covers holds created before the order id was known.
      OR: [
        ...(setuOrderId ? [{ setuOrderId }] : []),
        ...(sessionId ? [{ sessionId }] : []),
        ...(refId ? [{ sessionId: refId }] : []),
      ],
    },
    data: { status: next, resolvedAt: new Date() },
  });
}
