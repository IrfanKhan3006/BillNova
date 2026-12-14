-- Phase 3: bank accounts.
--
-- Additive: one new table. No type changes, so the pgbouncer cached-plan trap
-- does not apply.
--
-- Each account owns a ledger under Bank Accounts, one to one, so a business
-- with three accounts gets three lines on its Balance Sheet instead of one
-- called "Bank" holding their sum. `ledgerId` is UNIQUE, which is what makes
-- that one-to-one a fact of the database rather than a convention the service
-- is trusted to keep.
CREATE TABLE IF NOT EXISTS "bank_accounts" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ledgerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "bankName" TEXT,
    "accountNumber" TEXT,
    "ifsc" TEXT,
    "branch" TEXT,
    -- OD and CC run in credit, so a negative balance on them is normal rather
    -- than a reconciliation error.
    "accountType" TEXT NOT NULL DEFAULT 'CURRENT',
    "isDefault" BOOLEAN NOT NULL DEFAULT true,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "bank_accounts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "bank_accounts_ledgerId_key"
  ON "bank_accounts"("ledgerId");
CREATE UNIQUE INDEX IF NOT EXISTS "bank_accounts_tenantId_name_key"
  ON "bank_accounts"("tenantId", "name");
CREATE INDEX IF NOT EXISTS "bank_accounts_tenantId_idx"
  ON "bank_accounts"("tenantId");

DO $$
BEGIN
  ALTER TABLE "bank_accounts" ADD CONSTRAINT "bank_accounts_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "bank_accounts" ADD CONSTRAINT "bank_accounts_ledgerId_fkey"
    FOREIGN KEY ("ledgerId") REFERENCES "ledgers"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
