import { BbpsTxnStatus, Prisma, WalletTxType } from "../generated/prisma/client";
import { applyRewardBoost } from "./profileCompletion.service";
import { prisma } from "../config/prisma";
import { RewardsCalcService } from "./rewardsCalc.service";
import { RewardsConfigService } from "./rewardsConfig.service";
import { awardReferralBonusIfEligible } from "./referral.service";
import { walletService } from "./wallet.service";

export interface BbpsRewardSummary {
  cashbackEarned: number;
  ciPointsEarned: number;
  slabId: string | null;
  hasCashback: boolean;
  alreadyCredited?: boolean;
}

export interface BbpsRewardTxnInput {
  id?: string | null;
  userId?: string | null;
  status: BbpsTxnStatus;
  setuOrderId?: string | null;
  bbpsTxnId?: string | null;
  refId?: string | null;
  billerName?: string | null;
  category?: string | null;
  amountPaid?: Prisma.Decimal | number | string | null;
  billAmount?: Prisma.Decimal | number | string | null;
}

const ZERO_REWARDS: BbpsRewardSummary = {
  cashbackEarned: 0,
  ciPointsEarned: 0,
  slabId: null,
  hasCashback: false,
};

/**
 * Determine whether a BBPS bill payment is a Utility Bill (true) or Credit Card Bill (false).
 */
export function isUtilityBillCategory(category?: string | null, billerName?: string | null): boolean {
  const cat = (category || "").trim().toLowerCase();
  if (cat) {
    return !cat.includes("credit");
  }
  const name = (billerName || "").trim().toLowerCase();
  if (name.includes("credit card")) return false;
  return false;
}

function getCandidateKeys(txn: Pick<BbpsRewardTxnInput, "setuOrderId" | "bbpsTxnId" | "refId" | "id">): string[] {
  const seen = new Set<string>();
  for (const raw of [txn.setuOrderId, txn.bbpsTxnId, txn.refId, txn.id]) {
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) seen.add(trimmed);
    }
  }
  return Array.from(seen);
}

/**
 * Idempotently credit both Cashback and CI Points for a successful BBPS bill payment
 * using the real-time Credit Card / Utility slab tables in RewardsCalcService.
 */
export async function creditBbpsSlabRewards(txn: BbpsRewardTxnInput): Promise<BbpsRewardSummary> {
  if (process.env.BBPS_REWARDS_ENABLED === "false") return ZERO_REWARDS;
  if (!txn.userId || txn.status !== BbpsTxnStatus.SUCCESS) return ZERO_REWARDS;

  const amountNum = Number(txn.amountPaid ?? txn.billAmount ?? 0);
  if (!Number.isFinite(amountNum) || amountNum <= 0) return ZERO_REWARDS;

  const candidates = getCandidateKeys(txn);
  if (candidates.length === 0) return ZERO_REWARDS;

  const canonicalKey = candidates[0];
  const isUtility = isUtilityBillCategory(txn.category, txn.billerName);
  const rolled = RewardsCalcService.calculateCikkaPayRewards(canonicalKey, amountNum, isUtility);

  // Check if any candidate key already credited points or cashback (prevents double credit
  // when both Setu webhook and client receipt sync run for the same payment).
  let existingPtsDelta = 0;
  let existingCashPaise = 0;
  for (const key of candidates) {
    const ptsLedger = await prisma.loyaltyLedger.findUnique({
      where: { idempotencyKey: `EARN_BBPS:${key}` },
    });
    if (ptsLedger && ptsLedger.pointsDelta > 0) {
      existingPtsDelta = ptsLedger.pointsDelta;
    }
    const cbLedger = await prisma.loyaltyLedger.findUnique({
      where: { idempotencyKey: `EARN_BBPS_CB:${key}` },
    });
    if (cbLedger && cbLedger.cashPaiseDelta > 0) {
      existingCashPaise = cbLedger.cashPaiseDelta;
    }
    if (existingPtsDelta > 0 || existingCashPaise > 0) {
      return {
        cashbackEarned: Number((existingCashPaise / 100).toFixed(2)),
        ciPointsEarned: existingPtsDelta,
        slabId: rolled.slabId ?? null,
        hasCashback: existingCashPaise > 0,
        alreadyCredited: true,
      };
    }
  }

  const label = txn.billerName ? ` to ${txn.billerName}` : "";

  // Payments below ₹50: limited number of rewarded payments per user, counted per bill type
  // (official table: 2 for credit card and 2 for utility).
  const payCfg = RewardsConfigService.current().pay;
  const below50Limit = isUtility
    ? payCfg.utility.maxRewardedBelow50PerUser ?? 2 // utility always had a limit of 2
    : payCfg.creditCard.maxRewardedBelow50PerUser ?? null;
  if (below50Limit !== null && amountNum < 50 && rolled.ciPointsEarned > 0) {
    const priorBelow50 = await prisma.bbpsTransaction.findMany({
      where: {
        userId: txn.userId,
        status: BbpsTxnStatus.SUCCESS,
        amountPaid: { lt: 50 },
      },
      select: { id: true, category: true, billerName: true, setuOrderId: true, bbpsTxnId: true, refId: true },
    });
    const priorUtilityBelow50Count = priorBelow50.filter((row) => {
      const rowKeys = getCandidateKeys(row);
      if (rowKeys.some((k) => candidates.includes(k))) return false;
      return isUtilityBillCategory(row.category, row.billerName) === isUtility;
    }).length;
    if (priorUtilityBelow50Count >= below50Limit) {
      return {
        cashbackEarned: 0,
        ciPointsEarned: 0,
        slabId: isUtility ? "U0_LIMIT_REACHED" : "S0_LIMIT_REACHED",
        hasCashback: false,
      };
    }
  }

  if (rolled.ciPointsEarned > 0) {
    await walletService.creditPoints(txn.userId, rolled.ciPointsEarned, WalletTxType.EARN_BBPS, {
      idempotencyKey: `EARN_BBPS:${canonicalKey}`,
      description: `CI Points for bill payment${label} (${canonicalKey})`,
    });
    // One-time profile-completion boost (no-op unless the user has an unused boost).
    await applyRewardBoost(txn.userId, rolled.ciPointsEarned, `BBPS:${canonicalKey}`, `bill payment${label}`).catch((e: any) =>
      console.error(`[Boost] BBPS boost failed for ${txn.userId}: ${e?.message}`)
    );
  }

  const cashbackPaise = Math.round(rolled.cashbackEarned * 100);
  if (cashbackPaise > 0) {
    await walletService.creditCash(txn.userId, cashbackPaise, WalletTxType.EARN_CASHBACK, {
      idempotencyKey: `EARN_BBPS_CB:${canonicalKey}`,
      description: `Cashback for bill payment${label} (${canonicalKey})`,
    });
  }

  await awardReferralBonusIfEligible(txn.userId).catch(() => {});

  return {
    cashbackEarned: rolled.cashbackEarned,
    ciPointsEarned: rolled.ciPointsEarned,
    slabId: rolled.slabId ?? null,
    hasCashback: Boolean(rolled.hasCashback),
  };
}

/**
 * Reverse any CI Points and Cashback earned for a refunded BBPS bill payment.
 */
export async function reverseBbpsSlabRewards(txn: BbpsRewardTxnInput): Promise<void> {
  if (txn.status !== BbpsTxnStatus.REFUNDED) return;
  const candidates = getCandidateKeys(txn);

  for (const key of candidates) {
    const earnedPts = await prisma.loyaltyLedger.findUnique({
      where: { idempotencyKey: `EARN_BBPS:${key}` },
    });
    if (earnedPts && earnedPts.pointsDelta > 0) {
      try {
        await walletService.debitPoints(earnedPts.userId, earnedPts.pointsDelta, WalletTxType.DEBIT_BBPS, {
          idempotencyKey: `DEBIT_BBPS:${key}`,
          description: `CI Points reversed: bill payment refunded (${key})`,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("Insufficient")) {
          console.warn(
            `[BillPay rewards] Could not reverse ${earnedPts.pointsDelta} pts for refunded txn ${key}: ${msg}`
          );
        } else {
          throw e;
        }
      }
    }

    // Profile-completion boost points paid on this bill (if any) are reversed too.
    const earnedBoost = await prisma.loyaltyLedger.findUnique({
      where: { idempotencyKey: `EARN_BOOST:BBPS:${key}` },
    });
    if (earnedBoost && earnedBoost.pointsDelta > 0) {
      try {
        await walletService.debitPoints(earnedBoost.userId, earnedBoost.pointsDelta, WalletTxType.DEBIT_BBPS, {
          idempotencyKey: `DEBIT_BOOST:BBPS:${key}`,
          description: `Boost CI Points reversed: bill payment refunded (${key})`,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.includes("Insufficient")) throw e;
        console.warn(`[BillPay rewards] Could not reverse ${earnedBoost.pointsDelta} boost pts for refunded txn ${key}: ${msg}`);
      }
    }

    const earnedCb = await prisma.loyaltyLedger.findUnique({
      where: { idempotencyKey: `EARN_BBPS_CB:${key}` },
    });
    if (earnedCb && earnedCb.cashPaiseDelta > 0) {
      try {
        await walletService.debitCash(earnedCb.userId, earnedCb.cashPaiseDelta, WalletTxType.DEBIT_BBPS, {
          idempotencyKey: `DEBIT_BBPS_CB:${key}`,
          description: `Cashback reversed: bill payment refunded (${key})`,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("Insufficient")) {
          console.warn(
            `[BillPay rewards] Could not reverse ₹${(earnedCb.cashPaiseDelta / 100).toFixed(2)} cashback for refunded txn ${key}: ${msg}`
          );
        } else {
          throw e;
        }
      }
    }
  }
}
