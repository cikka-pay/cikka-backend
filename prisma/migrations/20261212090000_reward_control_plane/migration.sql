-- CreateTable
CREATE TABLE "reward_config_versions" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "config" JSONB NOT NULL,
    "checksum" TEXT NOT NULL,
    "changeNote" TEXT NOT NULL DEFAULT '',
    "effectiveFrom" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdByEmail" TEXT,
    "approvedById" TEXT,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "reward_config_versions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "reward_config_versions_version_key" ON "reward_config_versions"("version");
CREATE INDEX "reward_config_versions_status_idx" ON "reward_config_versions"("status");

-- CreateTable
CREATE TABLE "reward_config_audit" (
    "id" TEXT NOT NULL,
    "versionId" TEXT,
    "version" INTEGER,
    "adminId" TEXT NOT NULL,
    "adminEmail" TEXT,
    "action" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "diff" JSONB,
    "ip" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "reward_config_audit_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "reward_config_audit_createdAt_idx" ON "reward_config_audit"("createdAt");
