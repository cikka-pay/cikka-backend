-- Notification admin dashboard: template overrides, global settings, broadcast campaigns.
CREATE TABLE "notification_templates" (
  "key" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "screen" TEXT,
  "actionLabel" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "notification_templates_pkey" PRIMARY KEY ("key")
);

CREATE TABLE "notification_config" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "data" JSONB NOT NULL,
  "updatedBy" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "notification_config_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "notification_campaigns" (
  "id" TEXT NOT NULL,
  "seq" SERIAL NOT NULL,
  "segmentId" TEXT NOT NULL,
  "segmentName" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "screen" TEXT,
  "status" TEXT NOT NULL DEFAULT 'Scheduled',
  "targetUsers" INTEGER NOT NULL DEFAULT 0,
  "targetPercent" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "deliveredCount" INTEGER NOT NULL DEFAULT 0,
  "scheduledFor" TIMESTAMP(3),
  "sentAt" TIMESTAMP(3),
  "error" TEXT,
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "notification_campaigns_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "notification_campaigns_seq_key" ON "notification_campaigns"("seq");
CREATE INDEX "notification_campaigns_status_scheduledFor_idx" ON "notification_campaigns"("status", "scheduledFor");
CREATE INDEX "notification_campaigns_createdAt_idx" ON "notification_campaigns"("createdAt");
