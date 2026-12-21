-- Catch-up for schema.prisma fields that no earlier migration created (they were applied to some
-- databases out-of-band). Purely additive and idempotent: a database that already has them is unchanged,
-- a fresh database (CI, new environment) now matches the schema.

ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "shippingLabelUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "shipwayOrderId" TEXT,
  ADD COLUMN IF NOT EXISTS "shipwayShipmentId" TEXT;

ALTER TABLE "seller_onboarding"
  ADD COLUMN IF NOT EXISTS "dateOfBirth" TEXT,
  ADD COLUMN IF NOT EXISTS "dateOfIncorporation" TEXT,
  ADD COLUMN IF NOT EXISTS "panVerifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "panVerifiedBy" TEXT;

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "referralCode" TEXT,
  ADD COLUMN IF NOT EXISTS "referralRewarded" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS "users_referralCode_key" ON "users"("referralCode");

CREATE TABLE IF NOT EXISTS "ProductReview" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "userId" TEXT,
    "userName" TEXT,
    "userPhone" TEXT,
    "rating" INTEGER NOT NULL,
    "title" TEXT,
    "comment" TEXT,
    "photos" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "videoUrl" TEXT,
    "helpfulYes" INTEGER NOT NULL DEFAULT 0,
    "helpfulNo" INTEGER NOT NULL DEFAULT 0,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ProductReview_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ProductReview_productId_createdAt_idx" ON "ProductReview"("productId", "createdAt");
