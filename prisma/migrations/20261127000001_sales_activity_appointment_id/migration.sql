-- HighLevel appointment id on a Sales activity
--
-- A meeting made from a HighLevel booking event keeps the appointment's id, so
-- a repeat of the same event (HighLevel retries) finds the meeting instead of
-- making a second one, and a cancel, no-show or completed event can find it.
-- Additive only: one new empty text column (every existing activity stays
-- NULL) and a unique index on it. NULLs never clash in a unique index, so
-- nothing existing is affected, and a new nullable column with no default is
-- a catalog-only change in Postgres (no table rewrite).

-- AlterTable
ALTER TABLE "SalesActivity" ADD COLUMN     "ghlAppointmentId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "SalesActivity_ghlAppointmentId_key" ON "SalesActivity"("ghlAppointmentId");
