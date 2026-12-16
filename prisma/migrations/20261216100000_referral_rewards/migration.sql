-- Referral rewards (tiered, held until payment settles / Mall delivery + return window).
CREATE TABLE "referral_rewards" (
    "id" TEXT NOT NULL,
    "referrerId" TEXT NOT NULL,
    "friendId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "orderRef" TEXT NOT NULL,
    "amountPaise" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'AWAITING_PROFILE',
    "points" INTEGER NOT NULL DEFAULT 0,
    "tier" INTEGER,
    "unlockAfter" TIMESTAMP(3),
    "releasedAt" TIMESTAMP(3),
    "reversedAt" TIMESTAMP(3),
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "referral_rewards_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "referral_rewards_friendId_orderRef_key" ON "referral_rewards"("friendId", "orderRef");
CREATE INDEX "referral_rewards_referrerId_status_idx" ON "referral_rewards"("referrerId", "status");
CREATE INDEX "referral_rewards_friendId_status_idx" ON "referral_rewards"("friendId", "status");
CREATE INDEX "referral_rewards_status_source_idx" ON "referral_rewards"("status", "source");
