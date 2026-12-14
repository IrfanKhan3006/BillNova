-- Phase 3: imported bank statement lines.
--
-- Additive: one new table, no type changes.
--
-- The UNIQUE on (bankAccountId, fingerprint) is the load-bearing part. Bank
-- statements are routinely re-downloaded over an overlapping period, so an
-- import that cannot recognise a row it already holds would double every
-- transaction in the overlap -- and the resulting balance still looks
-- plausible, being a sum of real numbers. Enforcing it in the database rather
-- than in the service means a concurrent double-submit of the same file is
-- refused by Postgres, not by a check that happens to run first.
CREATE TABLE IF NOT EXISTS "bank_statement_lines" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "bankAccountId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "description" TEXT NOT NULL,
    "reference" TEXT,
    -- Signed from the account holder's point of view: positive is money in.
    -- The bank's "Debit" column means money leaving us, and that inversion is
    -- applied once at parse time.
    "amount" DECIMAL(18,2) NOT NULL,
    "balance" DECIMAL(18,2),
    "raw" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'UNMATCHED',
    "matchedEntryId" TEXT,
    "matchedAt" TIMESTAMP(3),
    "matchedById" TEXT,
    "importBatchId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bank_statement_lines_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "bank_statement_lines_bankAccountId_fingerprint_key"
  ON "bank_statement_lines"("bankAccountId", "fingerprint");
CREATE INDEX IF NOT EXISTS "bank_statement_lines_tenantId_bankAccountId_date_idx"
  ON "bank_statement_lines"("tenantId", "bankAccountId", "date");
CREATE INDEX IF NOT EXISTS "bank_statement_lines_tenantId_status_idx"
  ON "bank_statement_lines"("tenantId", "status");
CREATE INDEX IF NOT EXISTS "bank_statement_lines_importBatchId_idx"
  ON "bank_statement_lines"("importBatchId");

DO $$
BEGIN
  ALTER TABLE "bank_statement_lines"
    ADD CONSTRAINT "bank_statement_lines_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "bank_statement_lines"
    ADD CONSTRAINT "bank_statement_lines_bankAccountId_fkey"
    FOREIGN KEY ("bankAccountId") REFERENCES "bank_accounts"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
