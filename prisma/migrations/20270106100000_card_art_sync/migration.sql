-- Card Art follows the account: the chosen design is stored with the saved card so a reinstall / new phone keeps it.
ALTER TABLE "user_saved_cards" ADD COLUMN IF NOT EXISTS "artId" TEXT;
ALTER TABLE "user_saved_cards" ADD COLUMN IF NOT EXISTS "customArt" JSONB;
