CREATE TABLE IF NOT EXISTS "card_iin_cache" (
  "iin" TEXT NOT NULL,
  "network" TEXT NOT NULL DEFAULT 'UNKNOWN',
  "type" TEXT NOT NULL DEFAULT 'unknown',
  "subType" TEXT NOT NULL DEFAULT 'unknown',
  "issuerCode" TEXT,
  "issuerName" TEXT,
  "international" BOOLEAN NOT NULL DEFAULT false,
  "raw" JSONB,
  "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "notFound" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "card_iin_cache_pkey" PRIMARY KEY ("iin")
);

CREATE TABLE IF NOT EXISTS "card_variant_choices" (
  "iin" TEXT NOT NULL,
  "artId" TEXT NOT NULL,
  "count" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "card_variant_choices_pkey" PRIMARY KEY ("iin", "artId")
);

CREATE TABLE IF NOT EXISTS "card_variant_choice_users" (
  "userId" TEXT NOT NULL,
  "iin" TEXT NOT NULL,
  "artId" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "card_variant_choice_users_pkey" PRIMARY KEY ("userId", "iin")
);
