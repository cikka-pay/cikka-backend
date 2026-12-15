-- Locks Return & Cancellation on orders whose rewards the buyer redeemed early.
ALTER TABLE "orders" ADD COLUMN "rewardLockedAt" TIMESTAMP(3);
