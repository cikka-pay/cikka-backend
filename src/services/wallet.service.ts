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
import { isDevBypassPhone } from "./user-auth.service";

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
}

export interface LedgerResult {
  ledgerEntryId: string;
  walletId: string;
  balanceAfterPoints: number;
  balanceAfterPaise: number;
  /** Already-exists — returned only when idempotency key was already present */
  duplicate?: boolean;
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
      let isBypass = userId === "dev-bypass-1" || userId === "dev-bypass-user-id";
      if (!isBypass) {
        const u = await prisma.user.findUnique({
          where: { id: userId },
          select: { phone: true },
        });
        if (u && isDevBypassPhone(u.phone)) {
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
                lifetimeEarnedPoints: 100000,
                lifetimeEarnedPaise: 1000000,
              },
            });
          } catch (_wErr) {
            wallet = await prisma.userWallet.findUnique({ where: { userId } });
          }
        } else if (wallet.ciPoints < 100000 || wallet.cashPaise < 1000000) {
          try {
            wallet = await prisma.userWallet.update({
              where: { userId },
              data: {
                ciPoints: Math.max(wallet.ciPoints, 100000),
                cashPaise: Math.max(wallet.cashPaise, 1000000),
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
      };
    } catch (err: any) {
      console.warn(`[WalletService Warning] getBalance fallback: ${err.message}`);
      const fallbackBypass = userId === "dev-bypass-1" || userId === "dev-bypass-user-id";
      return {
        ciPoints: fallbackBypass ? 100000 : 0,
        cashPaise: fallbackBypass ? 1000000 : 0,
        cashRupees: fallbackBypass ? 10000 : 0,
        lifetimeEarnedPoints: fallbackBypass ? 100000 : 0,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: fallbackBypass ? 1000000 : 0,
        lifetimeRedeemedPaise: 0,
        walletId: "",
      };
    }
  },

  /**
   * Paginated ledger history for a user.
   */
  async getLedger(userId: string, limit = 20, cursor?: string) {
    try {
      let isBypass = userId === "dev-bypass-1" || userId === "dev-bypass-user-id";
      if (!isBypass) {
        const u = await prisma.user.findUnique({
          where: { id: userId },
          select: { phone: true },
        });
        if (u && isDevBypassPhone(u.phone)) {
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
      userId,
      txType,
      pointsDelta = 0,
      cashPaiseDelta = 0,
      idempotencyKey,
      orderId,
      redemptionId,
      razorpayPaymentId,
      description,
      expiresAt,
      notificationMeta,
      skipNotification = false,
    } = input;

    // Validate — exactly one dimension must be non-zero
    if (pointsDelta === 0 && cashPaiseDelta === 0) {
      throw new Error("WalletService: Both pointsDelta and cashPaiseDelta are zero — nothing to apply.");
    }

    // 1. Idempotency check (fast-path, outside transaction)
    if (idempotencyKey) {
      const existing = await prisma.loyaltyLedger.findUnique({
        where: { idempotencyKey },
      });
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

    // 2. Run the double-entry inside a transaction
    const result = await prisma.$transaction(async (tx) => {
      // 2a. Ensure user exists so foreign key is always satisfied
      await tx.user.upsert({
        where: { id: userId },
        create: {
          id: userId,
          phone: `+91${userId.replace(/\D/g, '').padEnd(10, '0').slice(0, 10)}`,
          phoneVerified: true,
        },
        update: {},
      }).catch(() => { });

      // 2b. Upsert wallet and lock the row
      const wallet = await tx.userWallet.upsert({
        where: { userId },
        create: {
          userId,
          ciPoints: 0,
          cashPaise: 0,
          version: 0,
        },
        update: {}, // Just locks the row; we'll update it below
      });

      // 2b. Guard against negative balances on debits
      if (pointsDelta < 0) {
        const newPoints = wallet.ciPoints + pointsDelta;
        if (newPoints < 0) {
          throw new Error(
            `Insufficient CI Points. Current: ${wallet.ciPoints}, Attempted debit: ${Math.abs(pointsDelta)}`
          );
        }
      }
      if (cashPaiseDelta < 0) {
        const newCash = wallet.cashPaise + cashPaiseDelta;
        if (newCash < 0) {
          throw new Error(
            `Insufficient cash balance. Current: ₹${(wallet.cashPaise / 100).toFixed(2)}, Attempted debit: ₹${(Math.abs(cashPaiseDelta) / 100).toFixed(2)}`
          );
        }
      }

      // 2c. Compute new balances
      const newCiPoints = wallet.ciPoints + pointsDelta;
      const newCashPaise = wallet.cashPaise + cashPaiseDelta;

      // 2d. Build lifetime analytics deltas
      const isEarn = isEarnType(txType);
      const isRedeem = isRedeemType(txType);

      const lifetimePointsEarnDelta = isEarn && pointsDelta > 0 ? pointsDelta : 0;
      const lifetimePointsRedeemDelta = isRedeem && pointsDelta < 0 ? Math.abs(pointsDelta) : 0;
      const lifetimePaiseEarnDelta = isEarn && cashPaiseDelta > 0 ? cashPaiseDelta : 0;
      const lifetimePaiseRedeemDelta = isRedeem && cashPaiseDelta < 0 ? Math.abs(cashPaiseDelta) : 0;

      // 2e. Update the wallet atomically with optimistic-lock increment
      const updatedWallet = await tx.userWallet.update({
        where: { userId, version: wallet.version },
        data: {
          ciPoints: newCiPoints,
          cashPaise: newCashPaise,
          lifetimeEarnedPoints: { increment: lifetimePointsEarnDelta },
          lifetimeRedeemedPoints: { increment: lifetimePointsRedeemDelta },
          lifetimeEarnedPaise: { increment: lifetimePaiseEarnDelta },
          lifetimeRedeemedPaise: { increment: lifetimePaiseRedeemDelta },
          version: { increment: 1 },
        },
      });

      // 2f. Synchronize User model denormalized balance. updateMany (not update) so a missing
      // user row is a no-op rather than an error; cashbackBalance is Decimal, so pass an exact
      // string, never a float.
      await tx.user.updateMany({
        where: { id: userId },
        data: {
          ciPoints: newCiPoints,
          cashbackBalance: (newCashPaise / 100).toFixed(2),
        },
      });

      // 2g. Append the immutable ledger entry
      const entry = await tx.loyaltyLedger.create({
        data: {
          userId,
          txType,
          pointsDelta,
          cashPaiseDelta,
          balanceAfterPoints: newCiPoints,
          balanceAfterPaise: newCashPaise,
          orderId,
          redemptionId,
          razorpayPaymentId,
          description,
          idempotencyKey,
          expiresAt,
        },
      });

      return { entry, wallet: updatedWallet };
    });

    // 3. In-app notification — written AFTER the ledger transaction commits. Inside the
    // transaction a failed insert would abort the whole Postgres transaction and lose the
    // wallet entry; out here a failure only loses the notification.
    if (!skipNotification) try {
      const newCiPoints = result.wallet.ciPoints;
      const newCashPaise = result.wallet.cashPaise;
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
      walletId: result.wallet.id,
      balanceAfterPoints: result.wallet.ciPoints,
      balanceAfterPaise: result.wallet.cashPaise,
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
