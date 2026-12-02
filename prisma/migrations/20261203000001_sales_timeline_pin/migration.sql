-- CreateTable
CREATE TABLE "SalesTimelinePin" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "eventKind" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SalesTimelinePin_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SalesTimelinePin_userId_targetKind_targetId_eventKind_eventId_key" ON "SalesTimelinePin"("userId", "targetKind", "targetId", "eventKind", "eventId");

-- CreateIndex
CREATE INDEX "SalesTimelinePin_targetKind_targetId_idx" ON "SalesTimelinePin"("targetKind", "targetId");

-- AddForeignKey
ALTER TABLE "SalesTimelinePin" ADD CONSTRAINT "SalesTimelinePin_userId_fkey" FOREIGN KEY ("userId") REFERENCES "TeamMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;
