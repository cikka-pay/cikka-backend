/**
 * mainAccount.service.ts
 *
 * Rewards Wallet -> Main Account withdrawals (CI Points and cashback).
 * Everything (idempotency check, balance check, wallet debit, main credit, grant consumption,
 * order lock) happens in ONE database transaction; a failure anywhere rolls back the lot.
 */
import { prisma } from "../config/prisma";
import { WalletTxType } from "../generated/prisma/client";
import { applyEntryTx, InsufficientBalanceError } from "./wallet.service";
import {
  consumeGrantsAndLock,
  getGrantBuckets,
  planWithdrawal,
  RewardHeldForReturnError,
  type RewardCurrency,
} from "./orderRewardLock.service";

export class RewardLockAckRequiredError extends Error {
  code = "REWARD_LOCK_ACK_REQUIRED" as const;
  constructor(
    public freeWithdrawable: number,
    public affectedOrders: Array<{ orderId: string; orderNumber: string; points?: number; cashPaise?: number }>
  ) {
    super("Withdrawing this amount will lock Return & Cancellation on some orders.");
  }
}

export interface WithdrawToMainResult {
  duplicate: boolean;
  currency: RewardCurrency;
  amount: number;
  wallet: { ciPoints: number; cashPaise: number };
  main: { ciPoints: number; cashPaise: number };
  lockedOrders: string[];
}

export async function withdrawToMain(params: {
  userId: string;
  currency: RewardCurrency;
  /** CI Points, or paise for CASH. Positive integer. */
  amount: number;
  acknowledgeLock?: boolean;
  idempotencyKey: string;
}): Promise<WithdrawToMainResult> {
  const { userId, currency, amount, acknowledgeLock = false, idempotencyKey } = params;
  if (!Number.isInteger(amount) || amount <= 0) throw new Error("amount must be a positive integer");
  const isPts = currency === "POINTS";
  const txType = isPts ? WalletTxType.WITHDRAW_TO_MAIN_POINTS : WalletTxType.WITHDRAW_TO_MAIN_CASH;
  const key = `WITHDRAW_TO_MAIN:${userId}:${idempotencyKey}`;

  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        // Serialise this user's withdrawals: lock the wallet row (create it first if missing).
        await tx.userWallet.createMany({ data: [{ userId }], skipDuplicates: true });
        await tx.$queryRaw`SELECT id FROM user_wallets WHERE "userId" = ${userId} FOR UPDATE`;

        const done = await tx.loyaltyLedger.findUnique({ where: { idempotencyKey: key } });
        const w0 = await tx.userWallet.findUniqueOrThrow({ where: { userId } });
        if (done) {
          return {
            duplicate: true, currency, amount,
            wallet: { ciPoints: w0.ciPoints, cashPaise: w0.cashPaise },
            main: { ciPoints: w0.mainCiPoints, cashPaise: w0.mainCashPaise },
            lockedOrders: [],
          };
        }

        const balance = isPts ? w0.ciPoints : w0.cashPaise;
        if (amount > balance) {
          throw new InsufficientBalanceError(
            isPts ? `Insufficient CI Points. Available: ${balance}` : `Insufficient cashback. Available: ₹${(balance / 100).toFixed(2)}`
          );
        }

        // Rewards of orders with an open return (REQUESTED / APPROVED) are held: never withdrawable, never consumable (flag 74).
        const { protectedGrants: grants, held } = await getGrantBuckets(userId, tx);
        const heldTotal = isPts ? held.points : held.cashPaise;
        if (amount > balance - heldTotal) {
          throw new InsufficientBalanceError(
            isPts
              ? `Insufficient CI Points. ${heldTotal} are held while a return is open (orders: ${held.orders.map((o) => o.orderNumber).join(", ")}).`
              : `Insufficient cashback. ₹${(heldTotal / 100).toFixed(2)} is held while a return is open (orders: ${held.orders.map((o) => o.orderNumber).join(", ")}).`
          );
        }
        const plan = planWithdrawal(currency, amount, balance, grants, heldTotal);
        if (plan.consumption.length > 0 && acknowledgeLock !== true) {
          throw new RewardLockAckRequiredError(
            plan.freeWithdrawable,
            plan.consumption.map((c) => ({
              orderId: c.orderId,
              orderNumber: c.orderNumber,
              ...(isPts ? { points: c.amount } : { cashPaise: c.amount }),
            }))
          );
        }

        const delta = isPts ? { pointsDelta: -amount } : { cashPaiseDelta: -amount };
        const credit = isPts ? { pointsDelta: amount } : { cashPaiseDelta: amount };
        await applyEntryTx(tx, {
          userId, txType, ...delta, pool: "WALLET", idempotencyKey: key,
          description: isPts ? "Withdrawn to Main Account (CI Points)" : "Withdrawn to Main Account (Cashback)",
        });
        const res = await applyEntryTx(tx, {
          userId, txType, ...credit, pool: "MAIN", idempotencyKey: `${key}:MAIN`,
          description: isPts ? "Received from Rewards Wallet (CI Points)" : "Received from Rewards Wallet (Cashback)",
        });
        let lockedOrders: string[];
        try {
          lockedOrders = await consumeGrantsAndLock(tx, currency, plan.consumption);
        } catch (e) {
          // A return was opened concurrently: report as insufficient (422), nothing changed.
          if (e instanceof RewardHeldForReturnError) throw new InsufficientBalanceError(`${e.message} (order ${e.orderNumbers.join(", ")})`);
          throw e;
        }

        return {
          duplicate: false, currency, amount,
          wallet: { ciPoints: res.wallet.ciPoints, cashPaise: res.wallet.cashPaise },
          main: { ciPoints: res.wallet.mainCiPoints, cashPaise: res.wallet.mainCashPaise },
          lockedOrders,
        };
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        // Racing duplicate of the same idempotency key: report it as a duplicate.
        const w = await prisma.userWallet.findUnique({ where: { userId } });
        return {
          duplicate: true, currency, amount,
          wallet: { ciPoints: w?.ciPoints ?? 0, cashPaise: w?.cashPaise ?? 0 },
          main: { ciPoints: w?.mainCiPoints ?? 0, cashPaise: w?.mainCashPaise ?? 0 },
          lockedOrders: [],
        };
      }
      if (err?.code === "P2034" && attempt < 3) continue;
      throw err;
    }
  }
}
