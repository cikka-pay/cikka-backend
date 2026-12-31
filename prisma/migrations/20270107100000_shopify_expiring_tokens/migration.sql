-- Shopify expiring offline tokens
ALTER TABLE "shopify_connections" ADD COLUMN IF NOT EXISTS "refreshToken" TEXT;
ALTER TABLE "shopify_connections" ADD COLUMN IF NOT EXISTS "accessTokenExpiresAt" TIMESTAMP(3);
ALTER TABLE "shopify_connections" ADD COLUMN IF NOT EXISTS "refreshTokenExpiresAt" TIMESTAMP(3);
