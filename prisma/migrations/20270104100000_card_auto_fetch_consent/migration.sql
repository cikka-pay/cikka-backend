ALTER TABLE "card_bill_cache" ADD COLUMN IF NOT EXISTS "autoFetchConsent" BOOLEAN NOT NULL DEFAULT false;
-- Old manual-fetch ladder state is meaningless now: reset it. Next fetch time is rebuilt from each bill's date.
UPDATE "card_bill_cache" SET "fetchCount" = 0, "nextFetchAt" = NULL;
