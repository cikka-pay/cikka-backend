-- Legacy User.ciPoints must not grant spendable points; UserWallet is authoritative.
ALTER TABLE "users" ALTER COLUMN "ciPoints" SET DEFAULT 0;
