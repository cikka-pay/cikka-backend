-- C-Cart (CI Points) orders are never returnable / exchangeable.
ALTER TABLE "orders" ADD COLUMN "isPointsRedemption" BOOLEAN NOT NULL DEFAULT false;

-- Backfill existing C-Cart orders (order numbers ORD-RW-xxxxxx).
UPDATE "orders" SET "isPointsRedemption" = true WHERE "orderNumber" LIKE 'ORD-RW-%';
