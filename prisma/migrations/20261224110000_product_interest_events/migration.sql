CREATE TABLE IF NOT EXISTS "product_interest_events" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "productId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "product_interest_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "product_interest_events_category_createdAt_idx" ON "product_interest_events"("category", "createdAt");
CREATE INDEX IF NOT EXISTS "product_interest_events_userId_createdAt_idx" ON "product_interest_events"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "product_interest_events_userId_type_category_createdAt_idx" ON "product_interest_events"("userId", "type", "category", "createdAt");
