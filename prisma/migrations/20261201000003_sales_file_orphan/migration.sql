-- Pipedrive files that match no person, organization, deal or lead
--
-- Additive only. SalesFile gets an `orphan` flag (default false, so every
-- existing file stays a normal file) and an optional `sourceRef` note saying
-- where Pipedrive had the file ("email:123", "activity:5"). Nothing existing is
-- changed or rewritten.

-- AlterTable
ALTER TABLE "SalesFile" ADD COLUMN     "orphan" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "sourceRef" TEXT;

-- CreateIndex
CREATE INDEX "SalesFile_orphan_idx" ON "SalesFile"("orphan");
