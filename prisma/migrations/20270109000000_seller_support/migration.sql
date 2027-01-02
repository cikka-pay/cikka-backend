-- Seller support channel: separate from app-user support tickets.
ALTER TABLE "admin_users" ADD COLUMN "supportChannel" TEXT NOT NULL DEFAULT 'USER';
ALTER TABLE "support_reply_templates" ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'USER';

CREATE TABLE "seller_support_tickets" (
    "id" TEXT NOT NULL,
    "ticketNumber" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'OTHER',
    "priority" TEXT NOT NULL DEFAULT 'MEDIUM',
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "description" TEXT NOT NULL,
    "attachments" JSONB,
    "orderId" TEXT,
    "assignedToId" TEXT,
    "resolvedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "seller_support_tickets_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "seller_support_messages" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "senderType" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "senderName" TEXT,
    "body" TEXT NOT NULL,
    "templateId" TEXT,
    "sentViaEmail" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "seller_support_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "seller_support_tickets_ticketNumber_key" ON "seller_support_tickets"("ticketNumber");
CREATE INDEX "seller_support_tickets_sellerId_createdAt_idx" ON "seller_support_tickets"("sellerId", "createdAt");
CREATE INDEX "seller_support_tickets_status_createdAt_idx" ON "seller_support_tickets"("status", "createdAt");
CREATE INDEX "seller_support_messages_ticketId_createdAt_idx" ON "seller_support_messages"("ticketId", "createdAt");

ALTER TABLE "seller_support_tickets" ADD CONSTRAINT "seller_support_tickets_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "sellers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "seller_support_messages" ADD CONSTRAINT "seller_support_messages_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "seller_support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
