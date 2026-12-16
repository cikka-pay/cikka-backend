-- Returns / exchange hardening: exchange cap, return SLA stamps, clawback shortfall record.

-- AlterTable
ALTER TABLE "orders" ADD COLUMN "exchangeCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "returns" ADD COLUMN "isExchange" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "sellerReminderAt" TIMESTAMP(3),
ADD COLUMN "escalatedAt" TIMESTAMP(3),
ADD COLUMN "sellerWhatsappMessageId" TEXT;

-- AlterTable
ALTER TABLE "order_reward_grants" ADD COLUMN "ptsUnrecovered" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "cashPaiseUnrecovered" INTEGER NOT NULL DEFAULT 0;

-- Backfill: exchanges were stored as Returns with an "EXCHANGE:" reason prefix.
UPDATE "returns" SET "isExchange" = true WHERE "reason" LIKE 'EXCHANGE:%';
UPDATE "orders" o SET "exchangeCount" = LEAST(2, c.n)
FROM (SELECT "orderId", COUNT(*)::int AS n FROM "returns" WHERE "isExchange" = true GROUP BY "orderId") c
WHERE o."id" = c."orderId";
