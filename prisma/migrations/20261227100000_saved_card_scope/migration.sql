-- Cikka Pay is credit-only. savedFor: PAY (Cikka Pay deck, also usable in Mall) | MALL (Mall checkout 1-tap only).
-- Existing rows stay PAY so nothing changes for current users.
ALTER TABLE "user_saved_cards" ADD COLUMN IF NOT EXISTS "savedFor" TEXT NOT NULL DEFAULT 'PAY';
