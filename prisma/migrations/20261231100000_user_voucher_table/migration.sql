-- The Prisma model UserVoucher maps to "UserVoucher", but earlier migrations only created the legacy
-- "user_vouchers" table. Without this table every Hubble voucher save fails and My Coupons stays empty.
-- Idempotent: safe where the table already exists (e.g. created via db push).
CREATE TABLE IF NOT EXISTS "UserVoucher" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "brandId" TEXT,
  "brandName" TEXT,
  "brandTitle" TEXT,
  "brandCategory" TEXT,
  "brandLogo" TEXT,
  "productId" TEXT,
  "orderReference" TEXT,
  "voucherCode" TEXT,
  "voucherPin" TEXT,
  "cardNumber" TEXT,
  "cardPin" TEXT,
  "cardType" TEXT,
  "amount" DECIMAL(10,2),
  "denomination" DECIMAL(10,2),
  "ciPointsUsed" INTEGER NOT NULL DEFAULT 0,
  "pointsBurned" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "validTill" TIMESTAMP(3),
  "redeemedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserVoucher_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "UserVoucher_userId_createdAt_idx" ON "UserVoucher"("userId", "createdAt");

-- Carry over any vouchers saved in the legacy table.
DO $$
BEGIN
  IF to_regclass('public.user_vouchers') IS NOT NULL THEN
    INSERT INTO "UserVoucher" ("id","userId","productId","orderReference","brandTitle","brandCategory","brandLogo",
      "cardNumber","cardPin","cardType","denomination","pointsBurned","status","validTill","redeemedAt","createdAt","updatedAt")
    SELECT "id","userId","productId","orderReference","brandTitle","brandCategory","brandLogo",
      "cardNumber","cardPin","cardType","denomination","pointsBurned","status"::text,"validTill","redeemedAt","createdAt","updatedAt"
    FROM "user_vouchers"
    ON CONFLICT ("id") DO NOTHING;
  END IF;
END $$;
