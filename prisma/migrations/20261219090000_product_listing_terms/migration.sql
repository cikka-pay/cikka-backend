-- Per-SKU listing terms and moderation
ALTER TABLE "products" ADD COLUMN "returnPolicy" TEXT NOT NULL DEFAULT '7_DAY_RETURN';
ALTER TABLE "products" ADD COLUMN "sellerTier" TEXT NOT NULL DEFAULT 'NORMAL';
ALTER TABLE "products" ADD COLUMN "commissionRate" DECIMAL(5,2) NOT NULL DEFAULT 22.00;
ALTER TABLE "products" ADD COLUMN "pickupAddress" JSONB;
ALTER TABLE "products" ADD COLUMN "rejectionReason" TEXT;
ALTER TABLE "products" ADD COLUMN "reviewedAt" TIMESTAMP(3);
