import { BbpsTransaction, BbpsTxnStatus, Prisma, WalletTxType } from "../generated/prisma/client";
import { applyRewardBoost } from "./profileCompletion.service";
import { prisma } from "../config/prisma";
import { RewardsCalcService } from "./rewardsCalc.service";
import { RewardsConfigService } from "./rewardsConfig.service";
import { resolveRewardMultiplier } from "./cardBillCache.service";
import { applyEntryTx, walletService, type DbTx } from "./wallet.service";

export interface BbpsRewardSummary {
  cashbackEarned: number;
  ciPointsEarned: number;
  slabId: string | null;
  hasCashback: boolean;
  alreadyCredited?: boolean;
  tier?: BbpsRewardTier;
  seq?: number;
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

// ─── Anti-splitting rules ──────────────────────────────────────────────────────
//
// Per bill/card, per cycle (calendar month, IST), counting successful payments in the order they are decided:
//   1st        → full slab reward (Table A credit card / Table B utility)
//   2nd & 3rd  → Tier-1 only: ₹0 cashback + 15 CI Points, whatever the amount
//   4th+       → nothing (and the app shows the receipt only, no rewards popup)
// Micro-payments (≤ ₹50): at most MICRO_REWARDED_LIMIT rewarded payments per user in total,
// across credit cards and utilities combined.
//
// "Same bill/card" = same user + same biller + same registered mobile number (Setu's webhook carries
// no card number / consumer number). Refunded or failed payments don't count.
//
// The decision is stored on the transaction row (rewardSeq / rewardTier / rewardPoints / rewardCashbackPaise)
// under a per-user Postgres advisory lock, so two payments landing at the same moment can't both be "1st".

export const TIER1_POINTS = 15;
export const MICRO_PAYMENT_MAX_RUPEES = 50;
export const MICRO_REWARDED_LIMIT = 2;

export type BbpsRewardTier = "FULL" | "TIER1" | "NONE" | "MICRO_CAP";

const IST_OFFSET_MS = 330 * 60 * 1000;

/** Start/end (UTC instants) of the IST calendar month containing `at`. */
export function istMonthWindow(at: Date): { start: Date; end: Date } {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  return {
    start: new Date(Date.UTC(y, m, 1) - IST_OFFSET_MS),
    end: new Date(Date.UTC(y, m + 1, 1) - IST_OFFSET_MS),
  };
}

/** Pure decision for a payment, given how many payments on the same bill/card were already decided this cycle. */
export function decideBbpsReward(params: {
  amount: number;
  isUtility: boolean;
  priorSameBillCount: number;
  priorMicroRewardedCount: number;
  canonicalKey: string;
  /** Golden Hour x streak multiplier (>= 1). Applied only to FULL / TIER1 so NONE / MICRO_CAP stay at 0. Default 1. */
  multiplier?: number;
}): { seq: number; tier: BbpsRewardTier; points: number; cashbackPaise: number; slabId: string | null } {
  const seq = params.priorSameBillCount + 1;
  if (seq >= 4) return { seq, tier: "NONE", points: 0, cashbackPaise: 0, slabId: null };
  if (params.amount <= MICRO_PAYMENT_MAX_RUPEES && params.priorMicroRewardedCount >= MICRO_REWARDED_LIMIT) {
    return { seq, tier: "MICRO_CAP", points: 0, cashbackPaise: 0, slabId: null };
  }
  const mult = params.multiplier && params.multiplier > 1 ? params.multiplier : 1;
  if (seq >= 2) return { seq, tier: "TIER1", points: Math.round(TIER1_POINTS * mult), cashbackPaise: 0, slabId: "TIER1" };
  const rolled = RewardsCalcService.calculateCikkaPayRewards(params.canonicalKey, params.amount, params.isUtility);
  return {
    seq,
    tier: "FULL",
    points: Math.round(rolled.ciPointsEarned * mult),
    cashbackPaise: Math.round(Math.round(rolled.cashbackEarned * 100) * mult),
    slabId: rolled.slabId ?? null,
  };
}

type DecidedRow = { rewardSeq: number | null; rewardTier: string | null; rewardPoints: number | null; rewardCashbackPaise: number | null };

/** Runs `fn` while holding a per-user advisory lock (falls back to no lock where $transaction isn't available, e.g. tests). */
async function withUserRewardLock<T>(userId: string, fn: (db: typeof prisma) => Promise<T>): Promise<T> {
  const client = prisma as any;
  if (typeof client.$transaction !== "function" || typeof client.$executeRaw !== "function") return fn(prisma);
  return client.$transaction(
    async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"bbps-reward:" + userId}))`;
      return fn(tx);
    },
    { timeout: 20_000, maxWait: 20_000 }
  );
}

/** Earlier decided, still-successful payments that the anti-splitting rules count against this one. */
async function countPriorRewardedPayments(
  db: typeof prisma,
  p: {
    userId: string;
    excludeId: string | null;
    billerId: string | null;
    mobileNumber: string | null;
    billerName: string | null;
    at: Date;
    amount: number;
  }
): Promise<{ priorSameBillCount: number; priorMicroRewardedCount: number }> {
  const { start, end } = istMonthWindow(p.at);
  // Earlier decided, still-successful payments on the same bill/card this cycle.
  const sameBillWhere: Prisma.BbpsTransactionWhereInput = {
    userId: p.userId,
    status: BbpsTxnStatus.SUCCESS,
    rewardTier: { not: null },
    ...(p.excludeId ? { id: { not: p.excludeId } } : {}),
    ...(p.billerId ? { billerId: p.billerId } : { billerName: p.billerName }),
    ...(p.mobileNumber ? { mobileNumber: p.mobileNumber } : {}),
    OR: [
      { paidOn: { gte: start, lt: end } },
      { paidOn: null, createdAt: { gte: start, lt: end } },
    ],
  };
  const priorSameBillCount = await db.bbpsTransaction.count({ where: sameBillWhere });

  const priorMicroRewardedCount =
    p.amount <= MICRO_PAYMENT_MAX_RUPEES
      ? await db.bbpsTransaction.count({
          where: {
            userId: p.userId,
            status: BbpsTxnStatus.SUCCESS,
            rewardTier: { in: ["FULL", "TIER1"] },
            amountPaid: { lte: MICRO_PAYMENT_MAX_RUPEES },
            ...(p.excludeId ? { id: { not: p.excludeId } } : {}),
          },
        })
      : 0;
  return { priorSameBillCount, priorMicroRewardedCount };
}

/**
 * What this payment would earn if Setu confirms it now — same rules as the real credit, nothing stored.
 * Used for the Rewards Wallet hold shown right after payment.
 */
export async function previewBbpsReward(p: {
  userId: string;
  amount: number;
  category?: string | null;
  billerName?: string | null;
  billerId?: string | null;
  mobileNumber?: string | null;
  previewKey: string;
}): Promise<{ tier: BbpsRewardTier; points: number; cashbackPaise: number }> {
  if (process.env.BBPS_REWARDS_ENABLED === "false") return { tier: "NONE", points: 0, cashbackPaise: 0 };
  if (!Number.isFinite(p.amount) || p.amount <= 0) return { tier: "NONE", points: 0, cashbackPaise: 0 };
  const counts = await countPriorRewardedPayments(prisma, {
    userId: p.userId,
    excludeId: null,
    billerId: p.billerId ?? null,
    mobileNumber: p.mobileNumber ?? null,
    billerName: p.billerName ?? null,
    at: new Date(),
    amount: p.amount,
  });
  const mult = await resolveRewardMultiplier({
    userId: p.userId, billerId: p.billerId, category: p.category, amountPaid: p.amount,
  }).catch(() => ({ total: 1 }));
  const d = decideBbpsReward({
    amount: p.amount,
    isUtility: isUtilityBillCategory(p.category, p.billerName),
    ...counts,
    canonicalKey: p.previewKey,
    multiplier: mult.total,
  });
  return { tier: d.tier, points: d.points, cashbackPaise: d.cashbackPaise };
}

/** Decide (once) and store the reward for this payment. Returns the stored decision. */
async function decideAndStore(
  txn: BbpsRewardTxnInput & { billerId?: string | null; mobileNumber?: string | null; paidOn?: Date | null; createdAt?: Date | null },
  amount: number,
  isUtility: boolean,
  canonicalKey: string
): Promise<{ tier: BbpsRewardTier; points: number; cashbackPaise: number; slabId: string | null; seq: number }> {
  const userId = txn.userId as string;
  return withUserRewardLock(userId, async (db) => {
    const row = txn.id
      ? ((await db.bbpsTransaction.findUnique({ where: { id: txn.id } })) as (BbpsTransaction & DecidedRow) | null)
      : null;
    if (row?.rewardTier) {
      return {
        tier: row.rewardTier as BbpsRewardTier,
        points: row.rewardPoints ?? 0,
        cashbackPaise: row.rewardCashbackPaise ?? 0,
        slabId: row.rewardTier,
        seq: row.rewardSeq ?? 0,
      };
    }

    const { priorSameBillCount, priorMicroRewardedCount } = await countPriorRewardedPayments(db, {
      userId,
      excludeId: txn.id ?? null,
      billerId: row?.billerId ?? txn.billerId ?? null,
      mobileNumber: row?.mobileNumber ?? txn.mobileNumber ?? null,
      billerName: txn.billerName ?? null,
      at: row?.paidOn ?? txn.paidOn ?? row?.createdAt ?? txn.createdAt ?? new Date(),
      amount,
    });

    // Golden Hour / streak boost is folded into the stored decision, so the normal EARN_BBPS / EARN_BBPS_CB
    // ledger rows carry it and reverseBbpsSlabRewards claws it back with the rest. Failure never blocks the reward.
    const mult = await resolveRewardMultiplier({
      userId,
      billerId: row?.billerId ?? txn.billerId ?? null,
      category: txn.category ?? row?.category ?? null,
      amountPaid: amount,
      rawPayload: row?.rawPayload,
      at: row?.paidOn ?? txn.paidOn ?? undefined,
    }).catch(() => ({ total: 1 }));
    const d = decideBbpsReward({ amount, isUtility, priorSameBillCount, priorMicroRewardedCount, canonicalKey, multiplier: mult.total });
    if (txn.id) {
      await db.bbpsTransaction.update({
        where: { id: txn.id },
        data: { rewardSeq: d.seq, rewardTier: d.tier, rewardPoints: d.points, rewardCashbackPaise: d.cashbackPaise },
      });
    }
    return d;
  });
}

/**
 * Credit Cashback and CI Points for a successful BBPS bill payment, applying the anti-splitting rules above.
 * Idempotent: the decision is stored once on the row, and wallet credits use per-payment idempotency keys,
 * so a webhook retry re-applies the same decision without double crediting.
 */
export async function creditBbpsSlabRewards(
  txn: BbpsRewardTxnInput & { billerId?: string | null; mobileNumber?: string | null; paidOn?: Date | null; createdAt?: Date | null },
  opts?: { releaseHold?: (tx: DbTx) => Promise<void> }
): Promise<BbpsRewardSummary> {
  if (process.env.BBPS_REWARDS_ENABLED === "false") return ZERO_REWARDS;
  if (!txn.userId || txn.status !== BbpsTxnStatus.SUCCESS) return ZERO_REWARDS;

  const amountNum = Number(txn.amountPaid ?? txn.billAmount ?? 0);
  if (!Number.isFinite(amountNum) || amountNum <= 0) return ZERO_REWARDS;

  const candidates = getCandidateKeys(txn);
  if (candidates.length === 0) return ZERO_REWARDS;

  const canonicalKey = candidates[0];
  const isUtility = isUtilityBillCategory(txn.category, txn.billerName);

  // Each part (points / cashback / boost) is checked independently across all candidate keys, so a retry
  // after a partial failure completes only the missing parts. (Credited under another key, e.g. before
  // the row learned its orderId, counts as credited.)
  const findLedger = async (prefix: string) => {
    for (const key of candidates) {
      const l = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `${prefix}${key}` } });
      if (l) return l;
    }
    return null;
  };
  const ptsLedger = await findLedger("EARN_BBPS:");
  const cbLedger = await findLedger("EARN_BBPS_CB:");
  const boostLedger = await findLedger("EARN_BOOST:BBPS:");
  const priorPts = ptsLedger && ptsLedger.pointsDelta > 0 ? ptsLedger.pointsDelta : 0;
  const priorCash = cbLedger && cbLedger.cashPaiseDelta > 0 ? cbLedger.cashPaiseDelta : 0;

  // Legacy rows credited without a stored decision: report what exists, never re-decide.
  const decided = txn.id ? await prisma.bbpsTransaction.findUnique({ where: { id: txn.id }, select: { rewardTier: true } }) : null;
  if ((priorPts > 0 || priorCash > 0) && txn.id && !decided?.rewardTier) {
    return {
      cashbackEarned: Number((priorCash / 100).toFixed(2)),
      ciPointsEarned: priorPts,
      slabId: null,
      hasCashback: priorCash > 0,
      alreadyCredited: true,
    };
  }

  const d = await decideAndStore(txn, amountNum, isUtility, canonicalKey);
  const label = txn.billerName ? ` to ${txn.billerName}` : "";
  const missing = { points: 0, cash: 0 };

  // Boost first (idempotent, own claim): it must never block the main credit below.
  if (d.points > 0 && !boostLedger) {
    await applyRewardBoost(txn.userId, d.points, `BBPS:${canonicalKey}`, `bill payment${label}`).catch((e: any) =>
      console.error(`[Boost] BBPS boost failed for ${txn.userId}: ${e?.message}`)
    );
  }

  // Missing points + cashback credited, and the hold released, in ONE transaction: all or nothing, and the
  // wallet total never double-counts (credit + hold) or dips in between.
  const needPts = d.points > 0 && !ptsLedger;
  const needCash = d.cashbackPaise > 0 && !cbLedger;
  if (needPts || needCash || opts?.releaseHold) {
    await prisma.$transaction(async (tx) => {
      if (needPts) {
        await applyEntryTx(tx, {
          userId: txn.userId as string,
          txType: WalletTxType.EARN_BBPS,
          pointsDelta: d.points,
          idempotencyKey: `EARN_BBPS:${canonicalKey}`,
          description: `CI Points for bill payment${label} (${canonicalKey})`,
        });
        missing.points = d.points;
      }
      if (needCash) {
        await applyEntryTx(tx, {
          userId: txn.userId as string,
          txType: WalletTxType.EARN_CASHBACK,
          cashPaiseDelta: d.cashbackPaise,
          idempotencyKey: `EARN_BBPS_CB:${canonicalKey}`,
          description: `Cashback for bill payment${label} (${canonicalKey})`,
        });
        missing.cash = d.cashbackPaise;
      }
      if (opts?.releaseHold) await opts.releaseHold(tx);
    });
    if ((missing.points > 0 || missing.cash > 0) && prisma.userNotification) {
      await prisma.userNotification
        .create({
          data: {
            userId: txn.userId,
            category: "bills",
            title: missing.points > 0 ? `+${missing.points.toLocaleString("en-IN")} CI Points Earned!` : `₹${(missing.cash / 100).toFixed(2)} Cashback Credited!`,
            body: `Rewards for your bill payment${label} have been added to your Rewards Wallet.`,
          } as any,
        })
        .catch(() => undefined);
    }
  }

  // Referral trigger/release is driven from the Setu webhook (billpayWebhook.applyRewards) + the referral sweep.

  return {
    cashbackEarned: Number((d.cashbackPaise / 100).toFixed(2)),
    ciPointsEarned: d.points,
    slabId: d.slabId,
    hasCashback: d.cashbackPaise > 0,
    tier: d.tier,
    seq: d.seq,
  };
}

type ClawCurrency = "POINTS" | "CASH";

/**
 * Claw back `amount` (points or paise): Rewards Wallet first, then Main (same currency) if the user
 * already withdrew. Anything still short is recorded in ReversalShortfall with an [ALERT].
 * Idempotent per (refKey, currency): the two ledger legs and the shortfall row are keyed.
 */
export async function clawbackWalletThenMain(p: {
  userId: string;
  amount: number;
  currency: ClawCurrency;
  keyBase: string; // wallet leg key; main leg = keyBase + ":MAIN"
  description: string;
  source: string;
}): Promise<{ walletTaken: number; mainTaken: number; shortfall: number }> {
  const { userId, amount, currency, keyBase } = p;
  const mainKey = `${keyBase}:MAIN`;
  const legAmount = (l: { pointsDelta: number; cashPaiseDelta: number } | null) =>
    l ? Math.abs(currency === "POINTS" ? l.pointsDelta : l.cashPaiseDelta) : 0;

  const debit = async (pool: "WALLET" | "MAIN", n: number, key: string) => {
    const opts = { idempotencyKey: key, description: p.description, pool } as any;
    return currency === "POINTS"
      ? walletService.debitPoints(userId, n, WalletTxType.DEBIT_BBPS, opts)
      : walletService.debitCash(userId, n, WalletTxType.DEBIT_BBPS, opts);
  };

  let walletTaken = legAmount(await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: keyBase } }));
  if (walletTaken === 0) {
    const bal = await walletService.getBalance(userId);
    const avail = currency === "POINTS" ? bal.ciPoints : bal.cashPaise;
    const take = Math.min(amount, Math.max(0, avail));
    if (take > 0) {
      await debit("WALLET", take, keyBase);
      walletTaken = take;
    }
  }
  let mainTaken = legAmount(await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: mainKey } }));
  const remainder = amount - walletTaken;
  if (remainder > 0 && mainTaken === 0) {
    const bal = await walletService.getBalance(userId);
    const avail = currency === "POINTS" ? bal.mainCiPoints : bal.mainCashPaise;
    const take = Math.min(remainder, Math.max(0, avail));
    if (take > 0) {
      await debit("MAIN", take, mainKey);
      mainTaken = take;
    }
  }
  const shortfall = Math.max(0, amount - walletTaken - mainTaken);
  if (shortfall > 0) {
    console.error(
      `[BillPay rewards][ALERT] reversal shortfall ${shortfall} ${currency === "POINTS" ? "pts" : "paise"} user=${userId} ref=${keyBase}`
    );
    await prisma.reversalShortfall.upsert({
      where: { refKey: keyBase },
      update: currency === "POINTS" ? { pointsShort: shortfall } : { cashPaiseShort: shortfall },
      create: {
        userId,
        source: p.source,
        refKey: keyBase,
        pointsShort: currency === "POINTS" ? shortfall : 0,
        cashPaiseShort: currency === "CASH" ? shortfall : 0,
      },
    });
  }
  return { walletTaken, mainTaken, shortfall };
}

/**
 * Reverse any CI Points and Cashback earned for a refunded BBPS bill payment.
 * Wallet first, then Main; unrecovered amounts are recorded as a ReversalShortfall. Throws on
 * unexpected errors so the caller can retry (it must not mark the webhook event processed).
 */
export async function reverseBbpsSlabRewards(txn: BbpsRewardTxnInput): Promise<void> {
  if (txn.status !== BbpsTxnStatus.REFUNDED && txn.status !== BbpsTxnStatus.FAILED) return;
  const candidates = getCandidateKeys(txn);

  for (const key of candidates) {
    const earnedPts = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `EARN_BBPS:${key}` } });
    if (earnedPts && earnedPts.pointsDelta > 0) {
      await clawbackWalletThenMain({
        userId: earnedPts.userId, amount: earnedPts.pointsDelta, currency: "POINTS",
        keyBase: `DEBIT_BBPS:${key}`, description: `CI Points reversed: bill payment refunded (${key})`, source: "BBPS_REFUND",
      });
    }
    const earnedBoost = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `EARN_BOOST:BBPS:${key}` } });
    if (earnedBoost && earnedBoost.pointsDelta > 0) {
      await clawbackWalletThenMain({
        userId: earnedBoost.userId, amount: earnedBoost.pointsDelta, currency: "POINTS",
        keyBase: `DEBIT_BOOST:BBPS:${key}`, description: `Boost CI Points reversed: bill payment refunded (${key})`, source: "BBPS_REFUND_BOOST",
      });
    }
    const earnedCb = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `EARN_BBPS_CB:${key}` } });
    if (earnedCb && earnedCb.cashPaiseDelta > 0) {
      await clawbackWalletThenMain({
        userId: earnedCb.userId, amount: earnedCb.cashPaiseDelta, currency: "CASH",
        keyBase: `DEBIT_BBPS_CB:${key}`, description: `Cashback reversed: bill payment refunded (${key})`, source: "BBPS_REFUND_CB",
      });
    }
  }
}
