CREATE TABLE IF NOT EXISTS "payment_intents" (
  "id" TEXT NOT NULL,
  "razorpayOrderId" TEXT NOT NULL,
  "userId" TEXT,
  "kind" TEXT NOT NULL,
  "amountPaise" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'CREATED',
  "razorpayPaymentId" TEXT,
  "meta" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "payment_intents_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_intents_razorpayOrderId_key" ON "payment_intents"("razorpayOrderId");
CREATE INDEX IF NOT EXISTS "payment_intents_status_createdAt_idx" ON "payment_intents"("status", "createdAt");
