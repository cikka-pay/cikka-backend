ALTER TABLE "returns" ADD COLUMN IF NOT EXISTS "evidencePhotos" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "returns" ADD COLUMN IF NOT EXISTS "resolution" TEXT;
ALTER TABLE "returns" ADD COLUMN IF NOT EXISTS "isDamageClaim" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "returns" ADD COLUMN IF NOT EXISTS "slaDueAt" TIMESTAMP(3);
ALTER TABLE "returns" ADD COLUMN IF NOT EXISTS "replacementOrderId" TEXT;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "isReplacement" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "parentOrderId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "returns_replacementOrderId_key" ON "returns"("replacementOrderId");
CREATE INDEX IF NOT EXISTS "returns_isDamageClaim_status_slaDueAt_idx" ON "returns"("isDamageClaim", "status", "slaDueAt");
CREATE INDEX IF NOT EXISTS "orders_parentOrderId_idx" ON "orders"("parentOrderId");

DO $$ BEGIN
  ALTER TABLE "returns" ADD CONSTRAINT "returns_replacementOrderId_fkey" FOREIGN KEY ("replacementOrderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "orders" ADD CONSTRAINT "orders_parentOrderId_fkey" FOREIGN KEY ("parentOrderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
