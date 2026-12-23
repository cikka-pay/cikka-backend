/**
 * wallet.controller.ts
 *
 * REST endpoints for the user-facing CI Points & cashback wallet.
 * All writes go through walletService which enforces double-entry atomicity.
 */

import { Request, Response } from "express";
import { healJoinerBonus } from "../services/profileCompletion.service";
import { getFreeWithdrawable } from "../services/orderRewardLock.service";
import { InsufficientBalanceError } from "../services/wallet.service";
import { RewardLockAckRequiredError, withdrawToMain } from "../services/mainAccount.service";
import { randomUUID } from "crypto";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import { walletService } from "../services/wallet.service";
import { WalletTxType } from "../generated/prisma/client";
import { z } from "zod";
import { getHeldTotals } from "../services/rewardHold.service";
import { formatCustomerLedgerDescription } from "../utils/ledgerDescription";

const APP_RATING_REWARD_POINTS = 150;

// ── GET /api/wallet/balance ───────────────────────────────────────────────────
/**
 * Returns the authenticated user's authoritative server-side wallet balance.
 * The client MUST use this endpoint — never trust AsyncStorage as source of truth.
 */
export const getWalletBalance = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  await healJoinerBonus(userId); // pays a completed-but-unpaid joining bonus before balances are read

  const [balance, ratingRewardEntry, held] = await Promise.all([
    walletService.getBalance(userId),
    prisma.loyaltyLedger.findUnique({
      where: { idempotencyKey: `APP_RATING:${userId}` },
      select: { id: true },
    }),
    getHeldTotals(userId),
  ]);
  const appRatingClaimed = Boolean(ratingRewardEntry);
  const freeWithdrawable = await getFreeWithdrawable(userId, balance);

  res.status(200).json({
    success: true,
    userId,
    app_rating_claimed: appRatingClaimed,
    // Rewards Wallet: where earnings land. Holds are display-only.
    wallet: {
      ciPoints: balance.ciPoints,
      cashPaise: balance.cashPaise,
      heldPoints: held.heldPoints,
      heldCashPaise: held.heldCashPaise,
    },
    // Main Account: the only spendable balances (Reward Store / C-Cart / Mall cashback discount).
    main: { ciPoints: balance.mainCiPoints, cashPaise: balance.mainCashPaise },
    // What can be withdrawn to Main without touching rewards of protected (in-transit / in-window) orders.
    freeWithdrawable,
    balance: {
      ci_points: balance.ciPoints,
      cash_paise: balance.cashPaise,
      cash_rupees: balance.cashRupees,
      // Rewards from payments Setu hasn't confirmed yet: shown, not spendable.
      // ci_points / cash_* above stay the withdrawable balance.
      held_points: held.heldPoints,
      held_cash_paise: held.heldCashPaise,
      held_cash_rupees: held.heldCashPaise / 100,
      lifetime_earned_points: balance.lifetimeEarnedPoints,
      lifetime_redeemed_points: balance.lifetimeRedeemedPoints,
      lifetime_earned_rupees: balance.lifetimeEarnedPaise / 100,
      lifetime_redeemed_rupees: balance.lifetimeRedeemedPaise / 100,
      app_rating_claimed: appRatingClaimed,
    },
  });
});

/** Ledger rows are CLEARED, except refund/reversal debits which are REVERSED. */
export function ledgerStatus(txType: string): "CLEARED" | "REVERSED" {
  return txType === "DEBIT_REFUND" || txType === "DEBIT_BBPS" ? "REVERSED" : "CLEARED";
}

/** Display-only pending Pay (BBPS) and referral holds: [{id,label,points,cash_paise,cash_rupees,status:"HOLD",source}]. */
async function getPendingHolds(userId: string) {
  const out: any[] = [];
  try {
    const pay = await prisma.rewardHold.findMany({
      where: { userId, status: "HELD", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    for (const h of pay) {
      out.push({
        id: h.id, source: h.source || "BBPS",
        label: h.billerName ? `Bill payment: ${h.billerName}` : "Bill payment reward",
        points: h.points, cash_paise: h.cashPaise, cash_rupees: h.cashPaise / 100, status: "HOLD", created_at: h.createdAt,
      });
    }
    const refs = await prisma.referralReward.findMany({
      where: { referrerId: userId, status: "PENDING_HOLD" },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    for (const r of refs) {
      out.push({
        id: r.id, source: "REFERRAL", label: "Referral reward (pending)",
        points: r.points, cash_paise: 0, cash_rupees: 0, status: "HOLD", created_at: r.createdAt,
      });
    }
  } catch (e: any) {
    console.warn(`[Wallet] holds lookup failed: ${e?.message}`);
  }
  return out;
}

// ── GET /api/wallet/ledger ────────────────────────────────────────────────────
/**
 * Paginated ledger history for the authenticated user.
 * Query params: ?limit=20&cursor=<ledgerEntryId>
 */
export const getWalletLedger = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  const limit = Math.min(Number(req.query.limit ?? 20), 100);
  const cursor = req.query.cursor as string | undefined;

  const { entries, nextCursor } = await walletService.getLedger(userId, limit, cursor);
  const holds = cursor ? [] : await getPendingHolds(userId);

  res.status(200).json({
    success: true,
    userId,
    entries: entries.map((e: any) => ({
      id: e.id,
      tx_type: e.txType,
      points_delta: e.pointsDelta,
      cash_paise_delta: e.cashPaiseDelta,
      cash_rupees_delta: e.cashPaiseDelta / 100,
      balance_after_points: e.balanceAfterPoints,
      balance_after_paise: e.balanceAfterPaise,
      balance_after_rupees: e.balanceAfterPaise / 100,
      pool: e.pool,
      order_id: e.orderId,
      redemption_id: e.redemptionId,
      description: formatCustomerLedgerDescription(e.description, e.txType),
      status: ledgerStatus(e.txType),
      expires_at: e.expiresAt,
      created_at: e.createdAt,
    })),
    holds,
    next_cursor: nextCursor,
  });
});

// ── POST /api/wallet/withdraw  (alias: /withdraw-to-main) ──────────────────────
/**
 * Move Rewards Wallet balance to the Main Account. See REWARDS_WALLET_CONTRACT.md.
 * Body: { amount: int>0, currency: "POINTS" | "CASH" (paise), acknowledgeLock?: boolean, idempotencyKey?: string }
 * Legacy body { type: "points"|"cashback", amount, idempotency_key } is still accepted.
 */
const WithdrawSchema = z
  .object({
    amount: z.number().positive(),
    currency: z.enum(["POINTS", "CASH"]).optional(),
    type: z.enum(["points", "cashback"]).optional(),
    acknowledgeLock: z.boolean().optional(),
    idempotencyKey: z.string().min(8).max(128).optional(),
    idempotency_key: z.string().min(8).max(128).optional(),
  })
  .refine((v) => v.currency || v.type, { message: "currency is required" });

export const withdrawFunds = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const parse = WithdrawSchema.safeParse({
    ...req.body,
    currency: typeof req.body?.currency === "string" ? req.body.currency.toUpperCase() : req.body?.currency,
  });
  if (!parse.success) {
    const first = parse.error.issues[0];
    res.status(400).json({
      success: false,
      error: `Invalid withdrawal request${first?.message ? `: ${first.message}` : ""}`,
      details: parse.error.flatten(),
    });
    return;
  }
  const v = parse.data;
  const currency = v.currency ?? (v.type === "cashback" ? "CASH" : "POINTS");
  if (currency === "POINTS" && v.amount > 100000) {
    res.status(400).json({ success: false, error: "Maximum single withdrawal limit for CI Points is 100,000 pts" });
    return;
  }
  // CASH is paise (integer). Legacy {type:"cashback"} may send rupees with decimals: convert to whole paise.
  let amount = v.amount;
  if (currency === "CASH" && !Number.isInteger(amount)) {
    if (v.type === "cashback" && !v.currency) amount = Math.round(amount * 100);
    else {
      res.status(400).json({ success: false, error: "Invalid withdrawal request: CASH amount must be whole paise" });
      return;
    }
  }
  if (currency === "POINTS" && !Number.isInteger(amount)) {
    res.status(400).json({ success: false, error: "Invalid withdrawal request: points must be a whole number" });
    return;
  }
  if (amount < 1) {
    res.status(400).json({ success: false, error: "Invalid withdrawal request: amount too small" });
    return;
  }
  const idempotencyKey = v.idempotencyKey ?? v.idempotency_key ?? (req.get("Idempotency-Key") || randomUUID());

  try {
    const r = await withdrawToMain({
      userId,
      currency,
      amount,
      acknowledgeLock: v.acknowledgeLock === true,
      idempotencyKey,
    });
    res.status(200).json({
      success: true,
      duplicate: r.duplicate,
      currency: r.currency,
      amount: r.amount,
      wallet: r.wallet,
      main: r.main,
      lockedOrders: r.lockedOrders,
    });
  } catch (err: any) {
    if (err instanceof RewardLockAckRequiredError) {
      res.status(409).json({
        success: false,
        code: err.code,
        error: err.message,
        affectedOrders: err.affectedOrders,
        freeWithdrawable: err.freeWithdrawable,
      });
      return;
    }
    if (err instanceof InsufficientBalanceError) {
      res.status(422).json({ success: false, code: err.code, error: err.message });
      return;
    }
    console.error(`[Withdraw] failed for ${userId}:`, err?.message || err);
    res.status(500).json({ success: false, error: "Withdrawal failed. Nothing was changed." });
  }
});

const rateAppSchema = z.object({
  rating: z.number().int().min(1).max(5).optional(),
  feedback: z.string().trim().max(500).optional(),
});

// ── POST /api/wallet/rate-app-reward ─────────────────────────────────────────
/**
 * Idempotently credits 150 CI Points to the user's Rewards Wallet when they rate Cikka.
 */
export const rateAppReward = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  const parsed = rateAppSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message || "Invalid rating payload",
    });
    return;
  }

  const rating = parsed.data.rating ?? 5;
  const feedback = parsed.data.feedback;

  const result = await walletService.creditPoints(
    userId,
    APP_RATING_REWARD_POINTS,
    WalletTxType.EARN_ADMIN,
    {
      idempotencyKey: `APP_RATING:${userId}`,
      description: "Rate Cikka & Earn 150 CI Points",
      notificationMeta: {
        category: "rewards",
        title: "+150 CI Points Credited!",
        body: "Thanks for rating Cikka — 150 CI Points have been credited to your Rewards Wallet.",
        screen: "wallet",
        params: { tab: "points" },
        actionLabel: "Open Wallet",
        extra: {
          source: "APP_RATING",
          rating,
          ...(feedback ? { feedback } : {}),
        },
      },
    }
  );

  res.status(200).json({
    success: true,
    alreadyClaimed: Boolean(result.duplicate),
    app_rating_claimed: true,
    pointsAwarded: result.duplicate ? 0 : APP_RATING_REWARD_POINTS,
    balance_after_points: result.balanceAfterPoints,
    balance_after_cash_rupees: result.balanceAfterPaise / 100,
    ledgerEntryId: result.ledgerEntryId,
  });
});
