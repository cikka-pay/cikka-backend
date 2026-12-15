-- CreateEnum
CREATE TYPE "RewardHoldStatus" AS ENUM ('HELD', 'RELEASED', 'VOIDED');

-- CreateTable
CREATE TABLE "reward_holds" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'BBPS',
    "sessionId" TEXT NOT NULL,
    "status" "RewardHoldStatus" NOT NULL DEFAULT 'HELD',
    "points" INTEGER NOT NULL DEFAULT 0,
    "cashPaise" INTEGER NOT NULL DEFAULT 0,
    "amountPaise" INTEGER NOT NULL DEFAULT 0,
    "billerName" TEXT,
    "tier" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reward_holds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "reward_holds_userId_sessionId_key" ON "reward_holds"("userId", "sessionId");

-- CreateIndex
CREATE INDEX "reward_holds_userId_status_idx" ON "reward_holds"("userId", "status");
