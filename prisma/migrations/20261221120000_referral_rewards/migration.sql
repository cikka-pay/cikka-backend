-- Referral engine: ReferralReward (one per referee) + signup abuse-check fields.
CREATE TYPE "ReferralRewardStatus" AS ENUM ('PENDING_HOLD', 'RELEASED', 'REVERSED');
CREATE TYPE "ReferralTriggerType" AS ENUM ('BBPS', 'MALL');

ALTER TABLE "users" ADD COLUMN "signupDeviceId" TEXT,
ADD COLUMN "signupIp" TEXT;

CREATE TABLE "referral_rewards" (
    "id" TEXT NOT NULL,
    "referrerId" TEXT NOT NULL,
    "refereeId" TEXT NOT NULL,
    "slotNo" INTEGER NOT NULL,
    "points" INTEGER NOT NULL,
    "status" "ReferralRewardStatus" NOT NULL DEFAULT 'PENDING_HOLD',
    "triggerType" "ReferralTriggerType" NOT NULL,
    "triggerRef" TEXT NOT NULL,
    "shortfallPoints" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),
    "reversedAt" TIMESTAMP(3),
    CONSTRAINT "referral_rewards_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "referral_rewards_refereeId_key" ON "referral_rewards"("refereeId");
CREATE INDEX "referral_rewards_referrerId_status_idx" ON "referral_rewards"("referrerId", "status");
CREATE INDEX "referral_rewards_status_triggerType_idx" ON "referral_rewards"("status", "triggerType");

ALTER TABLE "referral_rewards" ADD CONSTRAINT "referral_rewards_referrerId_fkey" FOREIGN KEY ("referrerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "referral_rewards" ADD CONSTRAINT "referral_rewards_refereeId_fkey" FOREIGN KEY ("refereeId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
