-- Cikka Pay anti-splitting: the reward decision for each bill payment.
ALTER TABLE "bbps_transactions" ADD COLUMN "rewardSeq" INTEGER,
ADD COLUMN "rewardTier" TEXT,
ADD COLUMN "rewardPoints" INTEGER,
ADD COLUMN "rewardCashbackPaise" INTEGER;

-- Looks up earlier payments on the same bill/card.
CREATE INDEX "bbps_transactions_userId_billerId_mobileNumber_idx" ON "bbps_transactions"("userId", "billerId", "mobileNumber");
