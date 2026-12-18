CREATE TABLE IF NOT EXISTS "card_bill_cache" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "cardKey" TEXT NOT NULL,
  "cardId" TEXT,
  "billerId" TEXT NOT NULL,
  "last4" TEXT NOT NULL,
  "billAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "minDue" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "dueDate" TIMESTAMP(3),
  "billDate" TIMESTAMP(3),
  "billNumber" TEXT,
  "customerName" TEXT,
  "lastFetchedAt" TIMESTAMP(3),
  "fetchCount" INTEGER NOT NULL DEFAULT 0,
  "nextFetchAt" TIMESTAMP(3),
  "lastPaidAt" TIMESTAMP(3),
  "lastPaidTxnId" TEXT,
  "streakCount" INTEGER NOT NULL DEFAULT 0,
  "lastStreakMonth" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "card_bill_cache_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "card_bill_cache_userId_cardKey_key" ON "card_bill_cache"("userId", "cardKey");
CREATE INDEX IF NOT EXISTS "card_bill_cache_userId_billerId_idx" ON "card_bill_cache"("userId", "billerId");

CREATE TABLE IF NOT EXISTS "bill_fetch_logs" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "cardKey" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "outcome" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bill_fetch_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "bill_fetch_logs_createdAt_outcome_idx" ON "bill_fetch_logs"("createdAt", "outcome");
CREATE INDEX IF NOT EXISTS "bill_fetch_logs_userId_cardKey_createdAt_idx" ON "bill_fetch_logs"("userId", "cardKey", "createdAt");
