-- Phase 0: per-tenant document numbering.
--
-- Replaces the nine prefix/counter column pairs on `tenants`, which did not
-- scale to the voucher types Phase 1 adds (journal, contra, receipt, payment),
-- hardcoded a 5-digit pad and a "-" separator, and had no fiscal-year reset --
-- an Indian business normally restarts its invoice series each April.
--
-- The old `tenants` columns are deliberately left in place: live tenants still
-- number from them and the allocator falls back to them for any tenant without
-- a series row, so this migration changes no existing behaviour. They can be
-- dropped once every tenant has been seeded.
--
-- `nextNumber` is allocated with a single atomic UPDATE ... RETURNING instead
-- of the previous read-count-then-write loop, which could hand the same number
-- to two concurrent requests.
--
-- See docs/ACCOUNTING_ROADMAP.md section 6.

CREATE TABLE IF NOT EXISTS "number_series" (
  "id"            TEXT NOT NULL,
  "tenantId"      TEXT NOT NULL,
  "documentType"  TEXT NOT NULL,
  "prefix"        TEXT NOT NULL,
  "separator"     TEXT NOT NULL DEFAULT '-',
  "padding"       INTEGER NOT NULL DEFAULT 5,
  "nextNumber"    INTEGER NOT NULL DEFAULT 1,
  "fiscalYearId"  TEXT,
  "resetAnnually" BOOLEAN NOT NULL DEFAULT false,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL,
  "deletedAt"     TIMESTAMP(3),

  CONSTRAINT "number_series_pkey" PRIMARY KEY ("id")
);

-- One series per tenant per document type per fiscal year. A NULL fiscalYearId
-- means one continuous series; Postgres treats NULLs as distinct in a unique
-- index, so the partial index below enforces the continuous case too.
CREATE UNIQUE INDEX IF NOT EXISTS "number_series_tenantId_documentType_fiscalYearId_key"
  ON "number_series" ("tenantId", "documentType", "fiscalYearId");

CREATE UNIQUE INDEX IF NOT EXISTS "number_series_tenant_type_continuous_key"
  ON "number_series" ("tenantId", "documentType")
  WHERE "fiscalYearId" IS NULL;

CREATE INDEX IF NOT EXISTS "number_series_tenantId_idx"
  ON "number_series" ("tenantId");

ALTER TABLE "number_series"
  ADD CONSTRAINT "number_series_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
