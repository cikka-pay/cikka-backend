-- Base tables: never created by an earlier migration (they only existed where the schema was pushed).
-- Production lacked them, which made the ALTERs below fail with 42P01. Idempotent.
CREATE TABLE IF NOT EXISTS "UserNotification" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "metadata" JSONB,
  "read" BOOLEAN NOT NULL DEFAULT false,
  "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserNotification_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "UserNotification_userId_read_createdAt_idx" ON "UserNotification"("userId", "read", "createdAt");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'UserNotification_userId_fkey') THEN
    ALTER TABLE "UserNotification" ADD CONSTRAINT "UserNotification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "UserPushToken" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "platform" TEXT,
  "deviceId" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserPushToken_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "UserPushToken_token_key" ON "UserPushToken"("token");
CREATE INDEX IF NOT EXISTS "UserPushToken_userId_idx" ON "UserPushToken"("userId");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'UserPushToken_userId_fkey') THEN
    ALTER TABLE "UserPushToken" ADD CONSTRAINT "UserPushToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "UserNotification" ADD COLUMN IF NOT EXISTS "priority" TEXT;
ALTER TABLE "UserNotification" ADD COLUMN IF NOT EXISTS "url" TEXT;
ALTER TABLE "UserNotification" ADD COLUMN IF NOT EXISTS "openedAt" TIMESTAMP(3);
ALTER TABLE "UserNotification" ADD COLUMN IF NOT EXISTS "ignoreCounted" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS "UserNotification_userId_priority_createdAt_idx" ON "UserNotification"("userId", "priority", "createdAt");

CREATE TABLE IF NOT EXISTS "ScheduledNotification" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "priority" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "url" TEXT,
  "data" JSONB,
  "sendAt" TIMESTAMP(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "cancelKey" TEXT,
  "dedupeKey" TEXT NOT NULL,
  "channels" JSONB,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "skipReason" TEXT,
  "notificationId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt" TIMESTAMP(3),
  CONSTRAINT "ScheduledNotification_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ScheduledNotification_dedupeKey_key" ON "ScheduledNotification"("dedupeKey");
CREATE INDEX IF NOT EXISTS "ScheduledNotification_status_sendAt_idx" ON "ScheduledNotification"("status", "sendAt");
CREATE INDEX IF NOT EXISTS "ScheduledNotification_cancelKey_status_idx" ON "ScheduledNotification"("cancelKey", "status");
CREATE INDEX IF NOT EXISTS "ScheduledNotification_userId_priority_status_sentAt_idx" ON "ScheduledNotification"("userId", "priority", "status", "sentAt");

CREATE TABLE IF NOT EXISTS "NotificationUserState" (
  "userId" TEXT NOT NULL,
  "lastAppOpenAt" TIMESTAMP(3),
  "consecutiveIgnoredPromos" INTEGER NOT NULL DEFAULT 0,
  "throttledSince" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "NotificationUserState_pkey" PRIMARY KEY ("userId")
);
