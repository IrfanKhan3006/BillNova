-- The partial unique index on `number_series` has to learn about branches.
--
-- WHY THIS IS A SEPARATE MIGRATION FROM 20261215200000_branches
--
-- That migration widened the Prisma unique index to four columns and assumed
-- that was the constraint. It was not. `20261206130000_number_series` also
-- created a *partial* unique index -- `(tenantId, documentType)` WHERE
-- `fiscalYearId IS NULL` -- because Postgres treats NULLs as distinct in a
-- unique index, so the four-column index does not actually stop two
-- continuous series for the same document type. Prisma cannot express a
-- partial index, so it is not in schema.prisma and nothing in the repo showed
-- it. The branches migration therefore left it in place, where it did the one
-- thing nobody wanted: it allowed the first branch its own INVOICE series and
-- refused the second with a bare 500.
--
-- Caught on dev at the second branch, which is the only way it could have been
-- caught -- the first one works.
--
-- The replacement is two partial indexes, because "one series per document
-- type" now means two different things:
--
--   * the business-wide series: at most one per document type, and `branchId`
--     is NULL, so the predicate has to pin both nullable columns;
--   * a branch's series: at most one per document type per branch, and
--     `branchId` is NOT NULL there, so that index has no nullable key column
--     and constrains for real.

DROP INDEX IF EXISTS "number_series_tenant_type_continuous_key";

-- The business-wide continuous series: one per tenant per document type.
CREATE UNIQUE INDEX IF NOT EXISTS "number_series_tenant_type_continuous_key"
  ON "number_series" ("tenantId", "documentType")
  WHERE "fiscalYearId" IS NULL AND "branchId" IS NULL;

-- A branch's continuous series: one per tenant per document type per branch.
CREATE UNIQUE INDEX IF NOT EXISTS "number_series_tenant_type_branch_continuous_key"
  ON "number_series" ("tenantId", "documentType", "branchId")
  WHERE "fiscalYearId" IS NULL AND "branchId" IS NOT NULL;
