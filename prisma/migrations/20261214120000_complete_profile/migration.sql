-- AlterEnum
ALTER TYPE "WalletTxType" ADD VALUE 'EARN_BOOST';

-- AlterTable
ALTER TABLE "users" ADD COLUMN "alternatePhone" TEXT,
ADD COLUMN "alternatePhoneVerifiedAt" TIMESTAMP(3),
ADD COLUMN "aadhaarNumber" TEXT,
ADD COLUMN "aadhaarHash" TEXT,
ADD COLUMN "profileCompletedAt" TIMESTAMP(3),
ADD COLUMN "rewardBoostGrantedAt" TIMESTAMP(3),
ADD COLUMN "rewardBoostUsedAt" TIMESTAMP(3),
ADD COLUMN "rewardBoostUsedRef" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "users_alternatePhone_key" ON "users"("alternatePhone");

-- CreateIndex
CREATE UNIQUE INDEX "users_aadhaarHash_key" ON "users"("aadhaarHash");
