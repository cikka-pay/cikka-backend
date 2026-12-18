CREATE TABLE IF NOT EXISTS "tokenize_refunds" (
  "paymentId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "refundId" TEXT,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "tokenize_refunds_pkey" PRIMARY KEY ("paymentId")
);
CREATE INDEX IF NOT EXISTS "tokenize_refunds_status_nextAttemptAt_idx" ON "tokenize_refunds"("status", "nextAttemptAt");
