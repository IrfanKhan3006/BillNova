-- Cost centres as an entity, budgets, and a cost centre on an expense.
--
-- `journal_lines.costCentre` already exists and stays a code rather than
-- becoming a foreign key: every line ever tagged carries the string, a report
-- grouping by it needs no join, and a centre that is renamed keeps its code
-- and therefore its history. What changes is that the code is now validated
-- against a list on the way in.

CREATE TABLE "cost_centres" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "parentId" TEXT,
  "description" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "deletedAt" TIMESTAMP(3),
  CONSTRAINT "cost_centres_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cost_centres_tenantId_code_key"
  ON "cost_centres"("tenantId", "code");
CREATE INDEX "cost_centres_tenantId_idx" ON "cost_centres"("tenantId");

ALTER TABLE "cost_centres" ADD CONSTRAINT "cost_centres_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cost_centres" ADD CONSTRAINT "cost_centres_parentId_fkey"
  FOREIGN KEY ("parentId") REFERENCES "cost_centres"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "budgets" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "ledgerId" TEXT,
  "costCentreId" TEXT,
  "periodStart" TIMESTAMP(3) NOT NULL,
  "periodEnd" TIMESTAMP(3) NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "notes" TEXT,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "deletedAt" TIMESTAMP(3),
  CONSTRAINT "budgets_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "budgets_tenantId_periodStart_periodEnd_idx"
  ON "budgets"("tenantId", "periodStart", "periodEnd");

ALTER TABLE "budgets" ADD CONSTRAINT "budgets_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_ledgerId_fkey"
  FOREIGN KEY ("ledgerId") REFERENCES "ledgers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_costCentreId_fkey"
  FOREIGN KEY ("costCentreId") REFERENCES "cost_centres"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Exactly one head per budget: a budget for a ledger *and* a centre would be
-- counted twice by any roll-up that walked either dimension. Enforced in the
-- database as well as the service, because a second write path would not know.
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_one_head"
  CHECK (("ledgerId" IS NULL) <> ("costCentreId" IS NULL));

ALTER TABLE "expenses" ADD COLUMN "costCentre" TEXT;
