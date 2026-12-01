-- Read-only history copied from Pipedrive (emails and call logs)
--
-- Additive only: one new empty table, two enums and indexes. Nothing existing is touched.

-- CreateEnum
CREATE TYPE "SalesHistoryKind" AS ENUM ('EMAIL', 'CALL', 'NOTE', 'ACTIVITY_NOTE');

-- CreateEnum
CREATE TYPE "SalesHistoryDirection" AS ENUM ('INBOUND', 'OUTBOUND', 'INTERNAL');

-- CreateTable
CREATE TABLE "SalesHistoryEntry" (
    "id" TEXT NOT NULL,
    "kind" "SalesHistoryKind" NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "direction" "SalesHistoryDirection" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "fromName" TEXT,
    "fromEmail" TEXT,
    "toNames" TEXT[],
    "pipedriveId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'pipedrive',
    "personId" TEXT,
    "dealId" TEXT,
    "leadId" TEXT,
    "organizationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalesHistoryEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SalesHistoryEntry_pipedriveId_key" ON "SalesHistoryEntry"("pipedriveId");

-- CreateIndex
CREATE INDEX "SalesHistoryEntry_personId_occurredAt_idx" ON "SalesHistoryEntry"("personId", "occurredAt" DESC);

-- CreateIndex
CREATE INDEX "SalesHistoryEntry_dealId_occurredAt_idx" ON "SalesHistoryEntry"("dealId", "occurredAt" DESC);

-- CreateIndex
CREATE INDEX "SalesHistoryEntry_leadId_idx" ON "SalesHistoryEntry"("leadId");

-- CreateIndex
CREATE INDEX "SalesHistoryEntry_organizationId_idx" ON "SalesHistoryEntry"("organizationId");

-- AddForeignKey
ALTER TABLE "SalesHistoryEntry" ADD CONSTRAINT "SalesHistoryEntry_personId_fkey" FOREIGN KEY ("personId") REFERENCES "SalesPerson"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalesHistoryEntry" ADD CONSTRAINT "SalesHistoryEntry_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "SalesDeal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalesHistoryEntry" ADD CONSTRAINT "SalesHistoryEntry_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "SalesLead"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalesHistoryEntry" ADD CONSTRAINT "SalesHistoryEntry_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "SalesOrganization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
