-- CreateTable
CREATE TABLE "order_address_changes" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "checkoutRef" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "oldAddress" JSONB NOT NULL,
    "newAddress" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "order_address_changes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "order_address_changes_orderId_idx" ON "order_address_changes"("orderId");
CREATE INDEX "order_address_changes_userId_createdAt_idx" ON "order_address_changes"("userId", "createdAt");
