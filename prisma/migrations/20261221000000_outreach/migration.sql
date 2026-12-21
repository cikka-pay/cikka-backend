CREATE TABLE "outreach_brands" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "website" TEXT NOT NULL,
  "niche" TEXT NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'manual',
  "status" TEXT NOT NULL DEFAULT 'NEW',
  "phone" TEXT,
  "instagram" TEXT,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "outreach_brands_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "outreach_brands_domain_key" ON "outreach_brands"("domain");
CREATE INDEX "outreach_brands_status_niche_idx" ON "outreach_brands"("status", "niche");

CREATE TABLE "outreach_contacts" (
  "id" TEXT NOT NULL,
  "brandId" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "name" TEXT,
  "role" TEXT NOT NULL DEFAULT 'GENERIC',
  "score" INTEGER NOT NULL DEFAULT 30,
  "status" TEXT NOT NULL DEFAULT 'NEW',
  "mxValid" BOOLEAN NOT NULL DEFAULT false,
  "unsubToken" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outreach_contacts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "outreach_contacts_email_key" ON "outreach_contacts"("email");
CREATE UNIQUE INDEX "outreach_contacts_unsubToken_key" ON "outreach_contacts"("unsubToken");
CREATE INDEX "outreach_contacts_status_score_idx" ON "outreach_contacts"("status", "score");
ALTER TABLE "outreach_contacts" ADD CONSTRAINT "outreach_contacts_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "outreach_brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "outreach_emails" (
  "id" TEXT NOT NULL,
  "contactId" TEXT NOT NULL,
  "step" INTEGER NOT NULL DEFAULT 1,
  "senderIdx" INTEGER NOT NULL,
  "resendId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'SENT',
  "error" TEXT,
  "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outreach_emails_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "outreach_emails_senderIdx_sentAt_idx" ON "outreach_emails"("senderIdx", "sentAt");
CREATE INDEX "outreach_emails_contactId_step_idx" ON "outreach_emails"("contactId", "step");
ALTER TABLE "outreach_emails" ADD CONSTRAINT "outreach_emails_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "outreach_contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "outreach_scrape_logs" (
  "id" TEXT NOT NULL,
  "niche" TEXT NOT NULL,
  "query" TEXT NOT NULL,
  "page" INTEGER NOT NULL DEFAULT 0,
  "engine" TEXT NOT NULL DEFAULT '',
  "candidates" INTEGER NOT NULL DEFAULT 0,
  "newBrands" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outreach_scrape_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "outreach_scrape_logs_niche_query_page_idx" ON "outreach_scrape_logs"("niche", "query", "page");

CREATE TABLE "outreach_settings" (
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outreach_settings_pkey" PRIMARY KEY ("key")
);
