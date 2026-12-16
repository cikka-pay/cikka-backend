-- Referral engine: ReferralReward (one per referee) + signup abuse-check fields.
--
-- A different "referral_rewards" table (friendId / source / orderRef / tier ...) was created earlier by
-- migration 20261216100000_referral_rewards. If it is present, move it aside, keep its data as
-- "referral_rewards_rajat_legacy", and carry over the rewards it already PAID (RELEASED rows) so nobody is
-- paid twice. (Its credits used the ledger key REFERRAL_REWARD:<id>; the reconciler honours that key.)
-- HELD / AWAITING_PROFILE / REVERSED / FORFEITED rows are not copied: nothing was paid for them, and the
-- referral sweep re-creates a reward for any friend who still qualifies.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'referral_rewards' AND column_name = 'friendId'
  ) THEN
    ALTER TABLE "referral_rewards" RENAME TO "referral_rewards_rajat_legacy";
    ALTER INDEX IF EXISTS "referral_rewards_pkey" RENAME TO "referral_rewards_rajat_legacy_pkey";
    ALTER INDEX IF EXISTS "referral_rewards_friendId_orderRef_key" RENAME TO "referral_rewards_rajat_legacy_friendId_orderRef_key";
    ALTER INDEX IF EXISTS "referral_rewards_referrerId_status_idx" RENAME TO "referral_rewards_rajat_legacy_referrerId_status_idx";
    ALTER INDEX IF EXISTS "referral_rewards_friendId_status_idx" RENAME TO "referral_rewards_rajat_legacy_friendId_status_idx";
    ALTER INDEX IF EXISTS "referral_rewards_status_source_idx" RENAME TO "referral_rewards_rajat_legacy_status_source_idx";
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ReferralRewardStatus') THEN
    CREATE TYPE "ReferralRewardStatus" AS ENUM ('PENDING_HOLD', 'RELEASED', 'REVERSED');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ReferralTriggerType') THEN
    CREATE TYPE "ReferralTriggerType" AS ENUM ('BBPS', 'MALL');
  END IF;
END $$;

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "signupDeviceId" TEXT,
ADD COLUMN IF NOT EXISTS "signupIp" TEXT;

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

-- Carry over what the earlier engine already paid (one RELEASED reward per friend, same id).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'referral_rewards_rajat_legacy') THEN
    INSERT INTO "referral_rewards" ("id", "referrerId", "refereeId", "slotNo", "points", "status", "triggerType", "triggerRef", "createdAt", "releasedAt")
    SELECT d."id", d."referrerId", d."friendId",
           COALESCE(d."tier", ROW_NUMBER() OVER (PARTITION BY d."referrerId" ORDER BY d."releasedAt")::int),
           d."points", 'RELEASED'::"ReferralRewardStatus",
           CASE WHEN d."source" = 'MALL' THEN 'MALL' ELSE 'BBPS' END::"ReferralTriggerType",
           d."orderRef", d."createdAt", COALESCE(d."releasedAt", d."updatedAt")
    FROM (
      SELECT DISTINCT ON (l."friendId") l.*
      FROM "referral_rewards_rajat_legacy" l
      WHERE l."status" = 'RELEASED'
        AND EXISTS (SELECT 1 FROM "users" u WHERE u."id" = l."friendId")
        AND EXISTS (SELECT 1 FROM "users" u2 WHERE u2."id" = l."referrerId")
      ORDER BY l."friendId", l."releasedAt" NULLS LAST
    ) d;
  END IF;
END $$;
