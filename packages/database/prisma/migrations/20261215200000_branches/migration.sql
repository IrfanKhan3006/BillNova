-- Branches (roadmap Phase 4, multi-branch).
--
-- A branch is a dimension on one set of books, not a second set: two shops in
-- one state share a GSTIN, file one return and have one Trial Balance. What is
-- genuinely new is its own numbering and its own address on the bill.

CREATE TABLE "branches" (
  "id"             TEXT NOT NULL,
  "tenantId"       TEXT NOT NULL,
  "name"           TEXT NOT NULL,
  "code"           TEXT NOT NULL,
  "address"        TEXT,
  "phone"          TEXT,
  "stateCode"      TEXT,
  "costCentreCode" TEXT,
  "warehouseId"    TEXT,
  "isDefault"      BOOLEAN NOT NULL DEFAULT false,
  "isActive"       BOOLEAN NOT NULL DEFAULT true,
  "createdById"    TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL,
  "deletedAt"      TIMESTAMP(3),

  CONSTRAINT "branches_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "branches_tenantId_code_key" ON "branches"("tenantId", "code");
CREATE INDEX "branches_tenantId_isActive_idx" ON "branches"("tenantId", "isActive");

ALTER TABLE "branches"
  ADD CONSTRAINT "branches_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "branches"
  ADD CONSTRAINT "branches_warehouseId_fkey"
  FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Which branch raised a bill. Nullable: every bill written before branches
-- existed has none, and so does every single-shop tenant.
ALTER TABLE "invoices" ADD COLUMN "branchId" TEXT;

ALTER TABLE "invoices"
  ADD CONSTRAINT "invoices_branchId_fkey"
  FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Branch-scoped numbering. Null stays the business-wide series, which is what
-- every tenant has today, so nothing renumbers.
ALTER TABLE "number_series" ADD COLUMN "branchId" TEXT;

ALTER TABLE "number_series"
  ADD CONSTRAINT "number_series_branchId_fkey"
  FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DROP INDEX IF EXISTS "number_series_tenantId_documentType_fiscalYearId_key";
CREATE UNIQUE INDEX "number_series_tenantId_documentType_fiscalYearId_branchId_key"
  ON "number_series"("tenantId", "documentType", "fiscalYearId", "branchId");
