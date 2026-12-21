CREATE TABLE IF NOT EXISTS "login_otps" (
  "id" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "codeHash" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "login_otps_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "login_otps_phone_createdAt_idx" ON "login_otps"("phone", "createdAt");

CREATE TABLE IF NOT EXISTS "cron_locks" (
  "name" TEXT NOT NULL,
  "lockedUntil" TIMESTAMP(3) NOT NULL,
  "lockedBy" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "cron_locks_pkey" PRIMARY KEY ("name")
);
