-- Live store sync (Shopify + WooCommerce): product links, order push queue, WooCommerce connection.
CREATE TABLE "woo_connections" (
    "id" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "siteUrl" TEXT NOT NULL,
    "consumerKey" TEXT NOT NULL,
    "consumerSecret" TEXT NOT NULL,
    "webhookSecret" TEXT NOT NULL,
    "lastSyncAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "woo_connections_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "woo_connections_sellerId_key" ON "woo_connections"("sellerId");
CREATE UNIQUE INDEX "woo_connections_siteUrl_key" ON "woo_connections"("siteUrl");

CREATE TABLE "store_product_links" (
    "id" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variants" JSONB NOT NULL,
    "snapshot" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "store_product_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "store_product_links_sellerId_platform_externalId_key" ON "store_product_links"("sellerId", "platform", "externalId");
CREATE INDEX "store_product_links_productId_idx" ON "store_product_links"("productId");

CREATE TABLE "store_order_pushes" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "externalOrderId" TEXT,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "store_order_pushes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "store_order_pushes_orderId_platform_key" ON "store_order_pushes"("orderId", "platform");
CREATE INDEX "store_order_pushes_status_nextAttemptAt_idx" ON "store_order_pushes"("status", "nextAttemptAt");
