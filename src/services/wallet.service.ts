/**
 * wallet.service.ts
 *
 * Double-entry server-side wallet for CI Points & ₹5 cashback.
 * ALL balance mutations happen inside a single Prisma transaction:
 *   1. Upsert UserWallet (optimistic-lock via `version`)
 *   2. Insert LoyaltyLedger row with idempotencyKey
 * This guarantees atomicity and prevents duplicate credits/debits.
 */

import { prisma } from "../config/prisma";
import { WalletTxType } from "../generated/prisma/client";
import { WalletNotificationMeta } from "../utils/userNotifications";
// Lazy: user-auth.service -> referral.service -> orderRewardLock.service imports this module (cycle).
async function isDevBypassPhone(phone: any): Promise<boolean> {
  const m = await import("./user-auth.service");
  return m.isDevBypassPhone(phone);
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface WalletBalance {
  ciPoints: number;
  cashPaise: number;
  cashRupees: number;
  lifetimeEarnedPoints: number;
  lifetimeRedeemedPoints: number;
  lifetimeEarnedPaise: number;
  lifetimeRedeemedPaise: number;
  walletId: string;
  /** Main Account (spendable) balances */
  mainCiPoints: number;
  mainCashPaise: number;
  mainCashRupees: number;
}

export interface LedgerEntryInput {
  userId: string;
  txType: WalletTxType;
  /** Positive = credit, Negative = debit. Exactly one of pointsDelta or cashPaiseDelta must be non-zero. */
  pointsDelta?: number;
  cashPaiseDelta?: number;
  idempotencyKey?: string;   // Caller-supplied; format: `<txType>:<sourceId>`
  orderId?: string;
  redemptionId?: string;
  razorpayPaymentId?: string;
  description?: string;
  expiresAt?: Date;
  notificationMeta?: WalletNotificationMeta;
  /** Skip the per-entry wallet notification (caller sends its own combined one). Default false. */
  skipNotification?: boolean;
  /**
   * Which balance moves. WALLET (default) = Rewards Wallet (ciPoints / cashPaise);
   * MAIN = Main Account (mainCiPoints / mainCashPaise), the only spendable balance.
   */
  pool?: WalletPool;
}

/** Interactive-transaction client of the (extended) prisma instance. */
export type DbTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

export type WalletPool = "WALLET" | "MAIN";

export class InsufficientBalanceError extends Error {
  code = "INSUFFICIENT_BALANCE" as const;
  constructor(message: string) {
    super(message);
    this.name = "InsufficientBalanceError";
  }
}

/** Dev-bypass wallets / phones exist only outside production. */
export function isDevBypassAllowed(): boolean {
  return process.env.NODE_ENV !== "production";
}

export interface LedgerResult {
  ledgerEntryId: string;
  walletId: string;
  balanceAfterPoints: number;
  balanceAfterPaise: number;
  /** Already-exists — returned only when idempotency key was already present */
  duplicate?: boolean;
}

export interface TxApplyResult {
  entry: { id: string; balanceAfterPoints: number; balanceAfterPaise: number };
  wallet: { id: string; ciPoints: number; cashPaise: number; mainCiPoints: number; mainCashPaise: number };
  duplicate: boolean;
}

/**
 * Core double-entry step; runs inside the caller's transaction so several entries
 * (e.g. withdraw: wallet debit + main credit + grant consumption + order lock) commit together.
 *
 * Atomicity: debits use a conditional UPDATE (`balance >= n`) so two concurrent debits can never
 * overdraw and never fail on a version conflict. Credits are plain increments. The idempotency
 * key is checked inside the transaction; a racing duplicate surfaces as P2002 on the ledger insert,
 * which `applyEntry` turns into `duplicate: true`.
 */
export async function applyEntryTx(tx: DbTx, input: LedgerEntryInput): Promise<TxApplyResult> {
  const {
    userId, txType, pointsDelta = 0, cashPaiseDelta = 0, idempotencyKey, orderId,
    redemptionId, razorpayPaymentId, description, expiresAt, pool = "WALLET",
  } = input;
  if (pointsDelta === 0 && cashPaiseDelta === 0) {
    throw new Error("WalletService: Both pointsDelta and cashPaiseDelta are zero — nothing to apply.");
  }
  if (!Number.isInteger(pointsDelta) || !Number.isInteger(cashPaiseDelta)) {
    throw new Error("WalletService: amounts must be integers.");
  }

  if (idempotencyKey) {
    const existing = await tx.loyaltyLedger.findUnique({ where: { idempotencyKey } });
    if (existing) {
      const w = await tx.userWallet.findUnique({ where: { userId } });
      return {
        entry: { id: existing.id, balanceAfterPoints: existing.balanceAfterPoints, balanceAfterPaise: existing.balanceAfterPaise },
        wallet: {
          id: w?.id ?? "", ciPoints: w?.ciPoints ?? 0, cashPaise: w?.cashPaise ?? 0,
          mainCiPoints: w?.mainCiPoints ?? 0, mainCashPaise: w?.mainCashPaise ?? 0,
        },
        duplicate: true,
      };
    }
  }

  // Ensure user + wallet rows exist (ON CONFLICT DO NOTHING; safe under concurrency).
  const userExists = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!userExists) {
    await tx.user.create({
      data: {
        id: userId,
        phone: `+91${userId.replace(/\D/g, "").padEnd(10, "0").slice(0, 10)}`,
        phoneVerified: true,
      },
    });
  }
  await tx.userWallet.createMany({ data: [{ userId }], skipDuplicates: true });

  const ptsField = pool === "MAIN" ? "mainCiPoints" : "ciPoints";
  const cashField = pool === "MAIN" ? "mainCashPaise" : "cashPaise";

  const isEarn = isEarnType(txType);
  const isRedeem = isRedeemType(txType);
  const data: Record<string, any> = { version: { increment: 1 } };
  const where: Record<string, any> = { userId };
  if (pointsDelta !== 0) {
    data[ptsField] = { increment: pointsDelta };
    if (pointsDelta < 0) where[ptsField] = { gte: -pointsDelta };
  }
  if (cashPaiseDelta !== 0) {
    data[cashField] = { increment: cashPaiseDelta };
    if (cashPaiseDelta < 0) where[cashField] = { gte: -cashPaiseDelta };
  }
  // Lifetime analytics only track the Rewards Wallet.
  if (pool === "WALLET") {
    if (isEarn && pointsDelta > 0) data.lifetimeEarnedPoints = { increment: pointsDelta };
    if (isRedeem && pointsDelta < 0) data.lifetimeRedeemedPoints = { increment: -pointsDelta };
    if (isEarn && cashPaiseDelta > 0) data.lifetimeEarnedPaise = { increment: cashPaiseDelta };
    if (isRedeem && cashPaiseDelta < 0) data.lifetimeRedeemedPaise = { increment: -cashPaiseDelta };
  }

  const updated = await tx.userWallet.updateMany({ where, data });
  if (updated.count === 0) {
    const w = await tx.userWallet.findUnique({ where: { userId } });
    const label = pool === "MAIN" ? "Main Account" : "Rewards Wallet";
    if (pointsDelta < 0) {
      throw new InsufficientBalanceError(
        `Insufficient CI Points in ${label}. Current: ${pool === "MAIN" ? w?.mainCiPoints : w?.ciPoints}, Attempted debit: ${Math.abs(pointsDelta)}`
      );
    }
    throw new InsufficientBalanceError(
      `Insufficient cash balance in ${label}. Current: ₹${(((pool === "MAIN" ? w?.mainCashPaise : w?.cashPaise) ?? 0) / 100).toFixed(2)}, Attempted debit: ₹${(Math.abs(cashPaiseDelta) / 100).toFixed(2)}`
    );
  }

  // Row is locked by our UPDATE until commit, so this read is consistent.
  const wallet = await tx.userWallet.findUniqueOrThrow({ where: { userId } });

  if (pool === "WALLET") {
    // Denormalised User mirror (cashbackBalance is Decimal: pass an exact string, never a float).
    await tx.user.updateMany({
      where: { id: userId },
      data: { ciPoints: wallet.ciPoints, cashbackBalance: (wallet.cashPaise / 100).toFixed(2) },
    });
  }

  const balanceAfterPoints = pool === "MAIN" ? wallet.mainCiPoints : wallet.ciPoints;
  const balanceAfterPaise = pool === "MAIN" ? wallet.mainCashPaise : wallet.cashPaise;
  const entry = await tx.loyaltyLedger.create({
    data: {
      userId, txType, pointsDelta, cashPaiseDelta, balanceAfterPoints, balanceAfterPaise,
      orderId, redemptionId, razorpayPaymentId, description, idempotencyKey, expiresAt, pool,
    },
  });
  return { entry, wallet, duplicate: false };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const EARN_TYPES = new Set<WalletTxType>([
  WalletTxType.EARN_ORDER,
  WalletTxType.EARN_SIGNUP,
  WalletTxType.EARN_REFERRAL,
  WalletTxType.EARN_CASHBACK,
  WalletTxType.EARN_BBPS,
  WalletTxType.EARN_ADMIN,
  WalletTxType.EARN_BBPS,
]);

const REDEEM_TYPES = new Set<WalletTxType>([
  WalletTxType.REDEEM_REWARD,
  WalletTxType.DEBIT_EXPIRY,
  WalletTxType.DEBIT_REFUND,
  WalletTxType.DEBIT_BBPS,
  WalletTxType.DEBIT_ADMIN,
  WalletTxType.CASHBACK_REDEEM,
  WalletTxType.WITHDRAW_TO_MAIN_POINTS,
  WalletTxType.WITHDRAW_TO_MAIN_CASH,
]);

function isEarnType(txType: WalletTxType): boolean {
  return EARN_TYPES.has(txType);
}

function isRedeemType(txType: WalletTxType): boolean {
  return REDEEM_TYPES.has(txType);
}

// ── Core Service ─────────────────────────────────────────────────────────────

export const walletService = {
  /**
   * Get the authoritative wallet balance for a user.
   * Returns zeros if the wallet has not been initialised yet.
   */
  async getBalance(userId: string): Promise<WalletBalance> {
    try {
      let isBypass = isDevBypassAllowed() && (userId === "dev-bypass-1" || userId === "dev-bypass-user-id");
      if (!isBypass && isDevBypassAllowed()) {
        const u = await prisma.user.findUnique({
          where: { id: userId },
          select: { phone: true },
        });
        if (u && (await isDevBypassPhone(u.phone))) {
          isBypass = true;
        }
      }

      let wallet = await prisma.userWallet.findUnique({ where: { userId } });

      if (isBypass) {
        if (!wallet) {
          try {
            wallet = await prisma.userWallet.create({
              data: {
                userId,
                ciPoints: 100000,
                cashPaise: 1000000, // ₹10,000 in paise
                mainCiPoints: 100000, // dev only: spendable too (isDevBypassAllowed)
                mainCashPaise: 1000000,
                lifetimeEarnedPoints: 100000,
                lifetimeEarnedPaise: 1000000,
              },
            });
          } catch (_wErr) {
            wallet = await prisma.userWallet.findUnique({ where: { userId } });
          }
        } else if (wallet.ciPoints < 100000 || wallet.cashPaise < 1000000 || wallet.mainCiPoints < 100000 || wallet.mainCashPaise < 1000000) {
          try {
            wallet = await prisma.userWallet.update({
              where: { userId },
              data: {
                ciPoints: Math.max(wallet.ciPoints, 100000),
                cashPaise: Math.max(wallet.cashPaise, 1000000),
                mainCiPoints: Math.max(wallet.mainCiPoints, 100000),
                mainCashPaise: Math.max(wallet.mainCashPaise, 1000000),
                lifetimeEarnedPoints: Math.max(wallet.lifetimeEarnedPoints, 100000),
                lifetimeEarnedPaise: Math.max(wallet.lifetimeEarnedPaise, 1000000),
              },
            });
          } catch (_uErr) {}
        }
      }

      if (!wallet) {
        return {
          ciPoints: 0,
          cashPaise: 0,
          cashRupees: 0,
          lifetimeEarnedPoints: 0,
          lifetimeRedeemedPoints: 0,
          lifetimeEarnedPaise: 0,
          lifetimeRedeemedPaise: 0,
          walletId: "",
          mainCiPoints: 0,
          mainCashPaise: 0,
          mainCashRupees: 0,
        };
      }
      return {
        ciPoints: wallet.ciPoints,
        cashPaise: wallet.cashPaise,
        cashRupees: wallet.cashPaise / 100,
        lifetimeEarnedPoints: wallet.lifetimeEarnedPoints,
        lifetimeRedeemedPoints: wallet.lifetimeRedeemedPoints,
        lifetimeEarnedPaise: wallet.lifetimeEarnedPaise,
        lifetimeRedeemedPaise: wallet.lifetimeRedeemedPaise,
        walletId: wallet.id,
        mainCiPoints: wallet.mainCiPoints,
        mainCashPaise: wallet.mainCashPaise,
        mainCashRupees: wallet.mainCashPaise / 100,
      };
    } catch (err: any) {
      console.warn(`[WalletService Warning] getBalance fallback: ${err.message}`);
      const fallbackBypass = isDevBypassAllowed() && (userId === "dev-bypass-1" || userId === "dev-bypass-user-id");
      return {
        ciPoints: fallbackBypass ? 100000 : 0,
        cashPaise: fallbackBypass ? 1000000 : 0,
        cashRupees: fallbackBypass ? 10000 : 0,
        lifetimeEarnedPoints: fallbackBypass ? 100000 : 0,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: fallbackBypass ? 1000000 : 0,
        lifetimeRedeemedPaise: 0,
        walletId: "",
        mainCiPoints: 0,
        mainCashPaise: 0,
        mainCashRupees: 0,
      };
    }
  },

  /**
   * Paginated ledger history for a user.
   */
  async getLedger(userId: string, limit = 20, cursor?: string) {
    try {
      let isBypass = isDevBypassAllowed() && (userId === "dev-bypass-1" || userId === "dev-bypass-user-id");
      if (!isBypass && isDevBypassAllowed()) {
        const u = await prisma.user.findUnique({
          where: { id: userId },
          select: { phone: true },
        });
        if (u && (await isDevBypassPhone(u.phone))) {
          isBypass = true;
        }
      }

      let entries = await prisma.loyaltyLedger.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      if (isBypass && entries.length === 0) {
        try {
          await prisma.loyaltyLedger.createMany({
            data: [
              {
                userId,
                txType: WalletTxType.EARN_SIGNUP,
                pointsDelta: 100000,
                cashPaiseDelta: 0,
                balanceAfterPoints: 100000,
                balanceAfterPaise: 0,
                description: "Dev Bypass Account Welcome CI Points Bonus",
                idempotencyKey: `BYPASS_SIGNUP_POINTS_${userId}`,
              },
              {
                userId,
                txType: WalletTxType.EARN_CASHBACK,
                pointsDelta: 0,
                cashPaiseDelta: 1000000,
                balanceAfterPoints: 100000,
                balanceAfterPaise: 1000000,
                description: "Dev Bypass Account Welcome Cashback Bonus",
                idempotencyKey: `BYPASS_SIGNUP_CASHBACK_${userId}`,
              },
            ],
            skipDuplicates: true,
          });
          entries = await prisma.loyaltyLedger.findMany({
            where: { userId },
            orderBy: { createdAt: "desc" },
            take: limit + 1,
          });
        } catch (_seedErr) {}
      }

      let nextCursor: string | null = null;
      if (entries.length > limit) {
        const nextItem = entries.pop();
        nextCursor = nextItem?.id ?? null;
      }

      return { entries, nextCursor };
    } catch (err: any) {
      console.warn(`[WalletService Warning] getLedger fallback: ${err.message}`);
      return { entries: [], nextCursor: null };
    }
  },

  /**
   * Apply a double-entry credit or debit.
   *
   * Safety guarantees:
   *   - Runs inside a serializable DB transaction.
   *   - Idempotency: if `idempotencyKey` is already present, returns the
   *     existing ledger entry without modifying the wallet (no double-credit).
   *   - Prevents negative balances for debit operations by checking BEFORE
   *     the transaction commits.
   */
  async applyEntry(input: LedgerEntryInput): Promise<LedgerResult> {
    const {
      userId, txType, pointsDelta = 0, cashPaiseDelta = 0, idempotencyKey, orderId, redemptionId,
      description, notificationMeta: _nm, skipNotification = false,
    } = input;

    if (pointsDelta === 0 && cashPaiseDelta === 0) {
      throw new Error("WalletService: Both pointsDelta and cashPaiseDelta are zero — nothing to apply.");
    }

    // Idempotency is checked inside the transaction (applyEntryTx); a concurrent duplicate hits
    // P2002 on the ledger key and is resolved to the existing entry. Deadlock/serialization
    // conflicts (P2034) are retried a few times.
    let result: TxApplyResult | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await prisma.$transaction((tx) => applyEntryTx(tx, input));
        break;
      } catch (err: any) {
        if (idempotencyKey && err?.code === "P2002") {
          const existing = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey } });
          if (existing) {
            return {
              ledgerEntryId: existing.id,
              walletId: "",
              balanceAfterPoints: existing.balanceAfterPoints,
              balanceAfterPaise: existing.balanceAfterPaise,
              duplicate: true,
            };
          }
        }
        if (err?.code === "P2034" && attempt < 3) {
          await new Promise((r) => setTimeout(r, 25 * (attempt + 1) + Math.random() * 25));
          continue;
        }
        throw err;
      }
    }

    if (result.duplicate) {
      return {
        ledgerEntryId: result.entry.id,
        walletId: result.wallet.id,
        balanceAfterPoints: result.entry.balanceAfterPoints,
        balanceAfterPaise: result.entry.balanceAfterPaise,
        duplicate: true,
      };
    }
    const pool = input.pool ?? "WALLET";
    const shown = {
      ciPoints: pool === "MAIN" ? result.wallet.mainCiPoints : result.wallet.ciPoints,
      cashPaise: pool === "MAIN" ? result.wallet.mainCashPaise : result.wallet.cashPaise,
      id: result.wallet.id,
    };
    // 3. In-app notification — written AFTER the ledger transaction commits. Inside the
    // transaction a failed insert would abort the whole Postgres transaction and lose the
    // wallet entry; out here a failure only loses the notification.
    if (!skipNotification) try {
      const newCiPoints = shown.ciPoints;
      const newCashPaise = shown.cashPaise;
      let notifTitle = "Wallet Updated";
      let notifCategory = "rewards";
      let notifBody = description || "Your Cikka wallet balance has been updated.";

      if (txType === WalletTxType.EARN_CASHBACK && cashPaiseDelta > 0) {
        notifTitle = `₹${(cashPaiseDelta / 100).toFixed(2)} Cashback Credited!`;
        notifCategory = "rewards";
        notifBody = description || `Instant cashback of ₹${(cashPaiseDelta / 100).toFixed(2)} credited to your account.`;
      } else if (
        (txType === WalletTxType.EARN_ORDER || txType === WalletTxType.EARN_BBPS) &&
        pointsDelta > 0
      ) {
        notifTitle = `+${pointsDelta.toLocaleString("en-IN")} CI Points Earned!`;
        notifCategory = txType === WalletTxType.EARN_BBPS ? "bills" : "rewards";
        notifBody = description || `${pointsDelta} CI Points have been added to your vault balance.`;
      } else if (txType === WalletTxType.REDEEM_REWARD && pointsDelta < 0) {
        notifTitle = `${Math.abs(pointsDelta).toLocaleString("en-IN")} CI Points Redeemed`;
        notifCategory = "rewards";
        notifBody = description || `Points burned for redemption #${redemptionId || ""}.`;
      } else if (txType === WalletTxType.CASHBACK_REDEEM && cashPaiseDelta < 0) {
        notifTitle = `₹${(Math.abs(cashPaiseDelta) / 100).toFixed(2)} Cash Applied`;
        notifCategory = "bills";
        notifBody = description || `Cashback balance applied towards transaction.`;
      }

      await prisma.userNotification.create({
        data: {
          userId,
          category: notifCategory,
          title: notifTitle,
          body: notifBody,
          metadata: {
            txType,
            pool,
            pointsDelta,
            cashPaiseDelta,
            balanceAfterPoints: newCiPoints,
            balanceAfterPaise: newCashPaise,
            orderId,
            redemptionId,
          },
        },
      });
    } catch (notifErr: any) {
      console.warn(`[WalletService] Notification write failed (ledger entry kept): ${notifErr?.message}`);
    }

    return {
      ledgerEntryId: result.entry.id,
      walletId: shown.id,
      balanceAfterPoints: shown.ciPoints,
      balanceAfterPaise: shown.cashPaise,
    };
  },

  /**
   * Credit CI Points (convenience wrapper around applyEntry).
   */
  async creditPoints(
    userId: string,
    points: number,
    txType: WalletTxType,
    opts?: Omit<LedgerEntryInput, "userId" | "txType" | "pointsDelta">
  ): Promise<LedgerResult> {
    if (points <= 0) throw new Error("creditPoints: points must be > 0");
    return this.applyEntry({ userId, txType, pointsDelta: points, ...opts });
  },

  /**
   * Debit CI Points (convenience wrapper — amount should be positive,
   * the wrapper negates it internally).
   */
  async debitPoints(
    userId: string,
    points: number,
    txType: WalletTxType,
    opts?: Omit<LedgerEntryInput, "userId" | "txType" | "pointsDelta">
  ): Promise<LedgerResult> {
    if (points <= 0) throw new Error("debitPoints: points must be > 0");
    return this.applyEntry({ userId, txType, pointsDelta: -points, ...opts });
  },

  /**
   * Credit cash (in paise).
   */
  async creditCash(
    userId: string,
    amountPaise: number,
    txType: WalletTxType,
    opts?: Omit<LedgerEntryInput, "userId" | "txType" | "cashPaiseDelta">
  ): Promise<LedgerResult> {
    if (amountPaise <= 0) throw new Error("creditCash: amountPaise must be > 0");
    return this.applyEntry({ userId, txType, cashPaiseDelta: amountPaise, ...opts });
  },

  /**
   * Debit cash (in paise, pass positive amount).
   */
  async debitCash(
    userId: string,
    amountPaise: number,
    txType: WalletTxType,
    opts?: Omit<LedgerEntryInput, "userId" | "txType" | "cashPaiseDelta">
  ): Promise<LedgerResult> {
    if (amountPaise <= 0) throw new Error("debitCash: amountPaise must be > 0");
    return this.applyEntry({ userId, txType, cashPaiseDelta: -amountPaise, ...opts });
  },
};
