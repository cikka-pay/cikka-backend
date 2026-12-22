CREATE TABLE IF NOT EXISTS "card_art_unlocks" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "last4" TEXT NOT NULL,
  "bin6" TEXT NOT NULL,
  "bankId" TEXT NOT NULL,
  "network" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "card_art_unlocks_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "card_art_unlocks_userId_last4_key" ON "card_art_unlocks"("userId", "last4");
