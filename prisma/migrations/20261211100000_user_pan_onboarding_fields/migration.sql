-- PAN onboarding: name split, DOB, duplicate-PAN hash and soft risk flags.
ALTER TABLE "users" ADD COLUMN "firstName" TEXT;
ALTER TABLE "users" ADD COLUMN "lastName" TEXT;
ALTER TABLE "users" ADD COLUMN "dateOfBirth" DATE;
ALTER TABLE "users" ADD COLUMN "panHash" TEXT;
ALTER TABLE "users" ADD COLUMN "panRiskFlag" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN "panRiskReasons" JSONB;

CREATE UNIQUE INDEX "users_panHash_key" ON "users"("panHash");
