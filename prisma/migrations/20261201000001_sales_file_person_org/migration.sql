-- Pipedrive person/organization files, and the pull's own run log
--
-- Additive only. SalesFile gets two empty nullable columns (every existing
-- file stays NULL) with foreign keys and indexes, so a file can sit on a person
-- or an organization instead of a deal or lead. SalesFilePullRun is a new table
-- holding the progress and report of the one-time file pull. Nothing existing
-- is changed or rewritten.

-- AlterTable
ALTER TABLE "SalesFile" ADD COLUMN     "organizationId" TEXT,
ADD COLUMN     "personId" TEXT;

-- CreateTable
CREATE TABLE "SalesFilePullRun" (
    "id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "cursor" JSONB,
    "counts" JSONB NOT NULL,
    "issues" JSONB NOT NULL,
    "startedById" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SalesFilePullRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SalesFile_personId_idx" ON "SalesFile"("personId");

-- CreateIndex
CREATE INDEX "SalesFile_organizationId_idx" ON "SalesFile"("organizationId");

-- AddForeignKey
ALTER TABLE "SalesFile" ADD CONSTRAINT "SalesFile_personId_fkey" FOREIGN KEY ("personId") REFERENCES "SalesPerson"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalesFile" ADD CONSTRAINT "SalesFile_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "SalesOrganization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
