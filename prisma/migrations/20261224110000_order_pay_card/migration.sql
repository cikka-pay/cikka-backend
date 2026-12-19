ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "payCardLast4" TEXT;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "payCardNetwork" TEXT;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "payCardBank" TEXT;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "payCardSource" TEXT;

CREATE INDEX IF NOT EXISTS "orders_userId_payCardLast4_createdAt_idx" ON "orders"("userId", "payCardLast4", "createdAt");
