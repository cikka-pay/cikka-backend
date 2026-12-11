-- AlterTable
ALTER TABLE "users" ADD COLUMN     "joinerBonusCreditedAt" TIMESTAMP(3),
ADD COLUMN     "kycReason" TEXT,
ADD COLUMN     "kycStatus" TEXT,
ADD COLUMN     "kycVerifiedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "pan_submissions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "dateOfBirth" DATE NOT NULL,
    "pan" TEXT NOT NULL,
    "panHash" TEXT NOT NULL,
    "panMasked" TEXT NOT NULL,
    "riskFlag" BOOLEAN NOT NULL DEFAULT false,
    "riskReasons" JSONB,
    "status" TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
    "tracesResult" TEXT,
    "tracesReason" TEXT,
    "notes" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reviewedBy" TEXT,
    "exportedAt" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "resultAt" TIMESTAMP(3),
    "bonusCreditedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pan_submissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_batches" (
    "id" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "slot" INTEGER NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "windowEnd" TIMESTAMP(3) NOT NULL,
    "exportedAt" TIMESTAMP(3),
    "exportedBy" TEXT,
    "lastResultAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kyc_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_portal_users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'KYC_VIEWER',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "totpSecret" TEXT,
    "totpEnabled" BOOLEAN NOT NULL DEFAULT false,
    "lastTotpStep" INTEGER,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kyc_portal_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_portal_sessions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "ip" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kyc_portal_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_exports" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kyc_exports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "traces_uploads" (
    "id" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileSha256" TEXT NOT NULL,
    "batchId" TEXT,
    "uploadedBy" TEXT NOT NULL,
    "rows" INTEGER NOT NULL,
    "verified" INTEGER NOT NULL,
    "failed" INTEGER NOT NULL,
    "unmatched" INTEGER NOT NULL,
    "alreadyProcessed" INTEGER NOT NULL,
    "errors" JSONB,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "traces_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_audit_logs" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "actorEmail" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "ip" TEXT,
    "detail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kyc_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "pan_submissions_batchId_status_idx" ON "pan_submissions"("batchId", "status");

-- CreateIndex
CREATE INDEX "pan_submissions_status_submittedAt_idx" ON "pan_submissions"("status", "submittedAt");

-- CreateIndex
CREATE INDEX "pan_submissions_panHash_idx" ON "pan_submissions"("panHash");

-- CreateIndex
CREATE INDEX "pan_submissions_userId_idx" ON "pan_submissions"("userId");

-- CreateIndex
CREATE INDEX "kyc_batches_date_idx" ON "kyc_batches"("date");

-- CreateIndex
CREATE UNIQUE INDEX "kyc_portal_users_email_key" ON "kyc_portal_users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "kyc_portal_sessions_tokenHash_key" ON "kyc_portal_sessions"("tokenHash");

-- CreateIndex
CREATE INDEX "kyc_portal_sessions_userId_idx" ON "kyc_portal_sessions"("userId");

-- CreateIndex
CREATE INDEX "kyc_exports_createdAt_idx" ON "kyc_exports"("createdAt");

-- CreateIndex
CREATE INDEX "traces_uploads_uploadedAt_idx" ON "traces_uploads"("uploadedAt");

-- CreateIndex
CREATE INDEX "kyc_audit_logs_createdAt_idx" ON "kyc_audit_logs"("createdAt");

-- CreateIndex
CREATE INDEX "kyc_audit_logs_action_idx" ON "kyc_audit_logs"("action");

-- AddForeignKey
ALTER TABLE "pan_submissions" ADD CONSTRAINT "pan_submissions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pan_submissions" ADD CONSTRAINT "pan_submissions_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "kyc_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_portal_sessions" ADD CONSTRAINT "kyc_portal_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "kyc_portal_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

