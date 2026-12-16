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

/** Create (once per Setu session) the hold for a payment the app just saw succeed. */
export async function createBbpsRewardHold(
  userId: string,
  input: {
    sessionId: string;
    amount: number;
    billerName?: string | null;
    category?: string | null;
    billerId?: string | null;
    mobileNumber?: string | null;
  }
): Promise<CreateHoldResult> {
  const none: CreateHoldResult = { status: "NONE", points: 0, cashPaise: 0, showPopup: false };
  const amount = Number(input.amount);
  if (!input.sessionId || !Number.isFinite(amount) || amount <= 0 || amount > MAX_HOLD_AMOUNT_RUPEES) return none;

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

  // Bound what an unconfirmed claim can show.
  const active = await prisma.rewardHold.count({ where: activeWhere(userId) });
  if (active >= MAX_ACTIVE_HOLDS) return none;

  const d = await previewBbpsReward({
    userId,
    amount,
    category: input.category,
    billerName: input.billerName,
    billerId: input.billerId,
    mobileNumber: input.mobileNumber,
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
        billerName: input.billerName ?? null,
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
  status: BbpsTxnStatus
): Promise<void> {
  if (!userId || !sessionId) return;
  const db = prisma as any;
  if (!db.rewardHold) return;
  let next: "RELEASED" | "VOIDED" | null = null;
  if (status === BbpsTxnStatus.SUCCESS) next = "RELEASED";
  else if (status === BbpsTxnStatus.FAILED || status === BbpsTxnStatus.REFUNDED) next = "VOIDED";
  if (!next) return;
  await db.rewardHold.updateMany({
    where: { userId, sessionId, status: "HELD" },
    data: { status: next, resolvedAt: new Date() },
  });
}
