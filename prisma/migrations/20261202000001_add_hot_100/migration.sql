-- Hot 100: a rep's personal list of up to 100 hottest leads or deals
--
-- Additive only. One new table, plus three settings columns on SalesSettings
-- (all with defaults, so the existing settings row stays valid). Nothing
-- existing is changed or rewritten.

-- AlterTable
ALTER TABLE "SalesSettings" ADD COLUMN     "hotAutoDropDays" INTEGER NOT NULL DEFAULT 30,
ADD COLUMN     "hotMondayDigest" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "hotVisibility" TEXT NOT NULL DEFAULT 'only_me';

-- CreateTable
CREATE TABLE "HotListEntry" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "leadId" TEXT,
    "dealId" TEXT,
    "rank" INTEGER NOT NULL,
    "pinnedForWeekAt" TIMESTAMP(3),
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "droppedAt" TIMESTAMP(3),
    "note" TEXT,

    CONSTRAINT "HotListEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "HotListEntry_userId_rank_idx" ON "HotListEntry"("userId", "rank");

-- CreateIndex
CREATE INDEX "HotListEntry_userId_droppedAt_idx" ON "HotListEntry"("userId", "droppedAt");

-- CreateIndex
CREATE INDEX "HotListEntry_leadId_idx" ON "HotListEntry"("leadId");

-- CreateIndex
CREATE INDEX "HotListEntry_dealId_idx" ON "HotListEntry"("dealId");

-- CreateIndex
CREATE UNIQUE INDEX "HotListEntry_userId_leadId_key" ON "HotListEntry"("userId", "leadId");

-- CreateIndex
CREATE UNIQUE INDEX "HotListEntry_userId_dealId_key" ON "HotListEntry"("userId", "dealId");

-- AddForeignKey
ALTER TABLE "HotListEntry" ADD CONSTRAINT "HotListEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "TeamMember"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotListEntry" ADD CONSTRAINT "HotListEntry_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "SalesLead"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HotListEntry" ADD CONSTRAINT "HotListEntry_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "SalesDeal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
