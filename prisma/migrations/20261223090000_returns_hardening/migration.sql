-- Returns / exchange hardening: per-item returns, idempotent refund claims, exchange payment tracking.

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN "returnedQty" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "returns"
ADD COLUMN "orderItemId" TEXT,
ADD COLUMN "variantId" TEXT,
ADD COLUMN "quantity" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "lineTotal" DECIMAL(10,2),
ADD COLUMN "cashRefunded" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN "cashbackRestored" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN "refundId" TEXT,
ADD COLUMN "transferReversalId" TEXT,
ADD COLUMN "settledAt" TIMESTAMP(3),
ADD COLUMN "rewardsReversedAt" TIMESTAMP(3),
ADD COLUMN "settlementPlan" JSONB,
ADD COLUMN "newProductId" TEXT,
ADD COLUMN "exchangeDelta" DECIMAL(10,2),
ADD COLUMN "deltaPaymentId" TEXT,
ADD COLUMN "deltaRefundId" TEXT,
ADD COLUMN "exchangeRoutedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "returns_deltaPaymentId_key" ON "returns"("deltaPaymentId");
CREATE INDEX "returns_orderId_productId_status_idx" ON "returns"("orderId", "productId", "status");

-- CreateTable
CREATE TABLE "refund_claims" (
    "id" TEXT NOT NULL,
    "reversalKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'REFUND',
    "targetId" TEXT NOT NULL,
    "orderId" TEXT,
    "amountPaise" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'CLAIMED',
    "providerId" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "refund_claims_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "refund_claims_reversalKey_key" ON "refund_claims"("reversalKey");
CREATE INDEX "refund_claims_orderId_idx" ON "refund_claims"("orderId");
CREATE INDEX "refund_claims_targetId_idx" ON "refund_claims"("targetId");

-- Backfill: existing returns were whole-order returns of the first matching line.
UPDATE "returns" r SET "quantity" = oi."quantity", "orderItemId" = oi."id", "lineTotal" = oi."quantity" * oi."unitPrice"
FROM (SELECT DISTINCT ON ("orderId", "productId") * FROM "order_items" ORDER BY "orderId", "productId", "id") oi
WHERE oi."orderId" = r."orderId" AND oi."productId" = r."productId" AND r."isExchange" = false;

-- Already approved/refunded returns count as fully applied and settled (settled under the old whole-order logic).
UPDATE "order_items" oi SET "returnedQty" = oi."quantity"
WHERE EXISTS (SELECT 1 FROM "returns" r WHERE r."orderId" = oi."orderId" AND r."productId" = oi."productId"
              AND r."isExchange" = false AND r."status" IN ('APPROVED','REFUNDED'));
UPDATE "returns" SET "settledAt" = "updatedAt", "rewardsReversedAt" = "updatedAt"
WHERE "isExchange" = false AND "status" IN ('APPROVED','REFUNDED');

-- Backfill deliveredAt once (no status-history table exists): last update time of delivered orders.
UPDATE "orders" SET "deliveredAt" = "updatedAt"
WHERE "deliveredAt" IS NULL AND "status" IN ('DELIVERED', 'EXCHANGE') AND "updatedAt" IS NOT NULL;

-- Orders parked in EXCHANGE (legacy) go back to DELIVERED so the 2-exchange cap is reachable.
UPDATE "orders" SET "status" = 'DELIVERED' WHERE "status" = 'EXCHANGE';
