-- Phase 3, workstream 1: expenses.
--
-- Additive only: one new table and one new counter column. No type is
-- changed, so the pgbouncer cached-plan trap that bit the 7 Dec decimal
-- migration does not apply here and no backend needs terminating.

-- The legacy numbering counter, alongside the other nine. A tenant with a
-- `number_series` row for EXPENSE never reads this, but the shared numbering
-- helper keeps it in step so that falling back cannot hand out a number that
-- already exists.
ALTER TABLE "tenants"
  ADD COLUMN IF NOT EXISTS "expenseCounter" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "expenses" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "expenseNumber" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    -- The expense head, from the tenant's own chart. A relation rather than a
    -- stored code, so a renamed head carries its history with it; what the
    -- expense was actually posted to is already permanent in the journal line.
    "ledgerId" TEXT NOT NULL,

    "amount" DECIMAL(18,2) NOT NULL,
    "taxRate" DECIMAL(5,2),
    "cgstAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "sgstAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "igstAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "cessAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "totalAmount" DECIMAL(18,2) NOT NULL,

    -- NOT NULL and with no default, deliberately. Section 17(5) blocks input
    -- credit on cars, food, entertainment and works contracts, and blocked tax
    -- is cost rather than a receivable. Defaulting to true would inflate every
    -- 3B claim; defaulting to false would discard real money. The caller says.
    "itcEligible" BOOLEAN NOT NULL,

    "settlement" TEXT NOT NULL,
    "paymentReference" TEXT,

    "vendorId" TEXT,
    "vendorGstin" TEXT,
    -- GSTR-2B matches on the supplier's own number and date, so an expense
    -- claiming credit without them cannot be reconciled.
    "supplierInvoiceNumber" TEXT,
    "supplierInvoiceDate" TIMESTAMP(3),

    "placeOfSupply" TEXT,
    "isInterState" BOOLEAN NOT NULL DEFAULT false,
    "placeOfSupplyBasis" TEXT NOT NULL DEFAULT 'UNKNOWN',

    "narration" TEXT,

    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "expenses_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "expenses_tenantId_expenseNumber_key"
  ON "expenses"("tenantId", "expenseNumber");
CREATE INDEX IF NOT EXISTS "expenses_tenantId_date_idx"
  ON "expenses"("tenantId", "date");
CREATE INDEX IF NOT EXISTS "expenses_tenantId_ledgerId_idx"
  ON "expenses"("tenantId", "ledgerId");
CREATE INDEX IF NOT EXISTS "expenses_tenantId_vendorId_idx"
  ON "expenses"("tenantId", "vendorId");

DO $$
BEGIN
  ALTER TABLE "expenses" ADD CONSTRAINT "expenses_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "expenses" ADD CONSTRAINT "expenses_ledgerId_fkey"
    FOREIGN KEY ("ledgerId") REFERENCES "ledgers"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "expenses" ADD CONSTRAINT "expenses_vendorId_fkey"
    FOREIGN KEY ("vendorId") REFERENCES "vendors"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
