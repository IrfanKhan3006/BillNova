-- Closing stock (roadmap R9).
--
-- One row per period end, carrying the valuation the figure came from, the
-- method, and any physical count that overrode it -- so the journal entry it
-- posts can still be explained a year later.

CREATE TABLE "stock_closings" (
  "id"             TEXT NOT NULL,
  "tenantId"       TEXT NOT NULL,
  "periodStart"    TIMESTAMP(3) NOT NULL,
  "asOn"           TIMESTAMP(3) NOT NULL,
  "valuation"      DECIMAL(18,2) NOT NULL,
  "method"         TEXT NOT NULL DEFAULT 'FIFO',
  "amount"         DECIMAL(18,2) NOT NULL,
  "countedReason"  TEXT,
  "narration"      TEXT,
  "closingEntryId" TEXT,
  "openingEntryId" TEXT,
  "postedAt"       TIMESTAMP(3),
  "createdById"    TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL,
  "deletedAt"      TIMESTAMP(3),

  CONSTRAINT "stock_closings_pkey" PRIMARY KEY ("id")
);

-- One closing per period end: a second would put the figure in the books twice.
CREATE UNIQUE INDEX "stock_closings_tenantId_asOn_key" ON "stock_closings"("tenantId", "asOn");
CREATE INDEX "stock_closings_tenantId_asOn_idx" ON "stock_closings"("tenantId", "asOn");

ALTER TABLE "stock_closings"
  ADD CONSTRAINT "stock_closings_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
