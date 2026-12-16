-- Referral hardening (flags 76-78).
-- NOTE: the new enum value 'VOID' is NOT referenced anywhere below (Postgres forbids using a value
-- added in the same transaction), so predicates list the three pre-existing values instead.
ALTER TYPE "ReferralRewardStatus" ADD VALUE IF NOT EXISTS 'VOID';

ALTER TABLE "referral_rewards"
  ADD COLUMN "needsReviewAt" TIMESTAMP(3),
  ADD COLUMN "reviewReason" TEXT;

-- One reward per referee among non-VOID rows (a VOIDed hold lets a later qualifying txn create a new one).
DROP INDEX IF EXISTS "referral_rewards_refereeId_key";
CREATE UNIQUE INDEX "referral_rewards_referee_active_key" ON "referral_rewards"("refereeId")
  WHERE "status" IN ('PENDING_HOLD', 'RELEASED', 'REVERSED');
CREATE INDEX "referral_rewards_refereeId_idx" ON "referral_rewards"("refereeId");

-- users.referredById has no earlier migration (it was created out-of-band in existing databases); make a fresh database match.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "referredById" TEXT;

-- Sweep / reconciler filters.
CREATE INDEX "referral_rewards_status_releasedAt_idx" ON "referral_rewards"("status", "releasedAt");
CREATE INDEX "users_referredById_profileCompletedAt_idx" ON "users"("referredById", "profileCompletedAt");
CREATE INDEX "bbps_transactions_userId_status_createdAt_idx" ON "bbps_transactions"("userId", "status", "createdAt");
CREATE INDEX "orders_userId_status_createdAt_idx" ON "orders"("userId", "status", "createdAt");
