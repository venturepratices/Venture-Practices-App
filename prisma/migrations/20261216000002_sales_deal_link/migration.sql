-- CreateTable
CREATE TABLE "SalesDealLink" (
    "id" TEXT NOT NULL,
    "dealId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SalesDealLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SalesDealLink_dealId_idx" ON "SalesDealLink"("dealId");

-- AddForeignKey
ALTER TABLE "SalesDealLink" ADD CONSTRAINT "SalesDealLink_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "SalesDeal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
