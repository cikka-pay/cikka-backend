-- Main Account balances + per-order reward grants (Reward Sovereignty Lock).

-- AlterEnum
ALTER TYPE "WalletTxType" ADD VALUE 'WITHDRAW_TO_MAIN_POINTS';
ALTER TYPE "WalletTxType" ADD VALUE 'WITHDRAW_TO_MAIN_CASH';

-- CreateEnum
CREATE TYPE "OrderRewardGrantStatus" AS ENUM ('ACTIVE', 'REVERSED');

-- AlterTable
ALTER TABLE "user_wallets" ADD COLUMN "mainCiPoints" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "mainCashPaise" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "loyalty_ledger" ADD COLUMN "pool" TEXT NOT NULL DEFAULT 'WALLET';

-- AlterTable
ALTER TABLE "reward_holds" ADD COLUMN "setuOrderId" TEXT;

-- CreateIndex
CREATE INDEX "reward_holds_setuOrderId_idx" ON "reward_holds"("setuOrderId");

-- CreateTable
CREATE TABLE "order_reward_grants" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "ptsGranted" INTEGER NOT NULL DEFAULT 0,
    "cashPaiseGranted" INTEGER NOT NULL DEFAULT 0,
    "ptsConsumed" INTEGER NOT NULL DEFAULT 0,
    "cashPaiseConsumed" INTEGER NOT NULL DEFAULT 0,
    "status" "OrderRewardGrantStatus" NOT NULL DEFAULT 'ACTIVE',
    "reversedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_reward_grants_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "order_reward_grants_orderId_key" ON "order_reward_grants"("orderId");

-- CreateIndex
CREATE INDEX "order_reward_grants_userId_status_createdAt_idx" ON "order_reward_grants"("userId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "order_reward_grants" ADD CONSTRAINT "order_reward_grants_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
