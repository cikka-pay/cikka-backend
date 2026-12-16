CREATE TABLE "hubble_orders" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "orderReference" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "denomination" INTEGER NOT NULL,
  "quantity" INTEGER NOT NULL,
  "points" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'DEBITED',
  "failureReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "hubble_orders_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "hubble_orders_orderReference_key" ON "hubble_orders"("orderReference");
CREATE INDEX "hubble_orders_status_createdAt_idx" ON "hubble_orders"("status", "createdAt");

CREATE TABLE "mall_cashback_reservations" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "razorpayOrderId" TEXT,
  "cashPaise" INTEGER NOT NULL,
  "quotedTotalPaise" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "mall_cashback_reservations_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "mall_cashback_reservations_razorpayOrderId_key" ON "mall_cashback_reservations"("razorpayOrderId");
CREATE INDEX "mall_cashback_reservations_status_createdAt_idx" ON "mall_cashback_reservations"("status", "createdAt");

CREATE TABLE "mall_cashback_shares" (
  "id" TEXT NOT NULL,
  "reservationId" TEXT NOT NULL,
  "orderNumber" TEXT NOT NULL,
  "paise" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mall_cashback_shares_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "mall_cashback_shares_orderNumber_key" ON "mall_cashback_shares"("orderNumber");

CREATE TABLE "reversal_shortfalls" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "refKey" TEXT NOT NULL,
  "pointsShort" INTEGER NOT NULL DEFAULT 0,
  "cashPaiseShort" INTEGER NOT NULL DEFAULT 0,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "reversal_shortfalls_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "reversal_shortfalls_refKey_key" ON "reversal_shortfalls"("refKey");

CREATE TABLE "pending_bbps_rewards" (
  "id" TEXT NOT NULL,
  "bbpsTxnId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "appliedAt" TIMESTAMP(3),
  CONSTRAINT "pending_bbps_rewards_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "pending_bbps_rewards_bbpsTxnId_key" ON "pending_bbps_rewards"("bbpsTxnId");
