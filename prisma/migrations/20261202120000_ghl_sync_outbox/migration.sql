-- App -> HighLevel outbound sync: outbox, settings row, identity columns
--
-- Every Sales change that should reach HighLevel is queued in GhlSyncOutbox in
-- the same transaction as the change. GhlSyncConfig is the single settings row
-- (id mappings, pause switch). The new columns remember which HighLevel record
-- each Sales row is synced to.
-- Additive only: two new tables and six new empty nullable columns (no default,
-- so a catalog-only change in Postgres, no table rewrite). NULLs never clash in
-- a unique index, so every existing row is unaffected.

-- AlterTable
ALTER TABLE "TeamMember" ADD COLUMN     "ghlUserId" TEXT;

-- AlterTable
ALTER TABLE "SalesPerson" ADD COLUMN     "ghlContactId" TEXT;

-- AlterTable
ALTER TABLE "SalesDeal" ADD COLUMN     "ghlContactId" TEXT,
ADD COLUMN     "ghlOpportunityId" TEXT;

-- AlterTable
ALTER TABLE "SalesActivity" ADD COLUMN     "ghlTaskId" TEXT;

-- AlterTable
ALTER TABLE "SalesNote" ADD COLUMN     "ghlNoteId" TEXT;

-- CreateTable
CREATE TABLE "GhlSyncOutbox" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "auditLogId" TEXT,
    "payload" JSONB NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "lastAttemptAt" TIMESTAMP(3),
    "ghlRequest" JSONB,
    "ghlResponse" JSONB,
    "succeededAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GhlSyncOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GhlSyncConfig" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "locationId" TEXT,
    "pipelineMap" JSONB NOT NULL DEFAULT '{}',
    "stageMap" JSONB NOT NULL DEFAULT '{}',
    "lostReasonMap" JSONB NOT NULL DEFAULT '{}',
    "customFieldMap" JSONB NOT NULL DEFAULT '{}',
    "tagForArchived" TEXT DEFAULT 'sales-archived',
    "pausedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GhlSyncConfig_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GhlSyncOutbox_auditLogId_key" ON "GhlSyncOutbox"("auditLogId");

-- CreateIndex
CREATE UNIQUE INDEX "GhlSyncOutbox_idempotencyKey_key" ON "GhlSyncOutbox"("idempotencyKey");

-- CreateIndex
CREATE INDEX "GhlSyncOutbox_status_nextAttemptAt_idx" ON "GhlSyncOutbox"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "GhlSyncOutbox_entityType_entityId_createdAt_idx" ON "GhlSyncOutbox"("entityType", "entityId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "GhlSyncOutbox_createdAt_idx" ON "GhlSyncOutbox"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SalesPerson_ghlContactId_key" ON "SalesPerson"("ghlContactId");

-- CreateIndex
CREATE UNIQUE INDEX "SalesDeal_ghlOpportunityId_key" ON "SalesDeal"("ghlOpportunityId");

-- CreateIndex
CREATE UNIQUE INDEX "SalesNote_ghlNoteId_key" ON "SalesNote"("ghlNoteId");

-- CreateIndex
CREATE UNIQUE INDEX "SalesActivity_ghlTaskId_key" ON "SalesActivity"("ghlTaskId");
