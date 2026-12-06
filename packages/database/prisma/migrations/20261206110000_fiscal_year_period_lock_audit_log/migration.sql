-- Phase 0 / F4: fiscal years, period locks, and an append-only audit trail.
--
-- Why this exists: documents in this product are mutable and soft-deleted via
-- `deletedAt`. Once a GST return is filed, or the books are closed for a year,
-- a posted document must not change silently -- an amended invoice behind a
-- filed GSTR-1 makes the return wrong with no trace, and a changed figure
-- behind a closed year makes the Trial Balance disagree with what a CA signed
-- off. Today nothing prevents either, and there is no record of who changed
-- what: `AuditLog` did not exist at all.
--
-- `fiscal_years` gives each tenant explicit accounting periods (Indian fiscal
-- years run 1 April to 31 March) with a close flag. A closed period refuses
-- writes to documents dated inside it; corrections are then made by dating the
-- document in an open period, or by a deliberate reopen.
--
-- `audit_logs` records every write that passes through the Prisma client,
-- written by a client extension rather than by each module, so coverage does
-- not depend on per-module discipline.
--
-- See docs/ACCOUNTING_ROADMAP.md section 3 (F4).
--
-- Both tables are new, so nothing existing is touched and no backfill is
-- needed. No tenant gets a fiscal year here: a tenant with no periods is
-- treated as unlocked, because absence of a period is absence of a close
-- decision, not a close. Were this migration to insert a default year instead,
-- the 17 live tenants would gain periods nobody decided on.

-- Accounting periods. Dates are stored at midnight UTC and both ends are
-- inclusive, so a year ending 31 March owns the whole of 31 March.
CREATE TABLE IF NOT EXISTS "fiscal_years" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3) NOT NULL,
    "isClosed" BOOLEAN NOT NULL DEFAULT false,
    "closedAt" TIMESTAMP(3),
    "closedById" TEXT,
    "closeNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fiscal_years_pkey" PRIMARY KEY ("id")
);

-- One period per start date, and one per name, per tenant. Postgres cannot
-- express "no two periods overlap" without an exclusion constraint over a
-- range type, which would mean changing the column types; the resolver in code
-- instead sorts by start date and takes the first match, so an overlap caused
-- by bad data gives a deterministic answer rather than one that depends on row
-- order.
CREATE UNIQUE INDEX IF NOT EXISTS "fiscal_years_tenantId_startDate_key" ON "fiscal_years"("tenantId", "startDate");
CREATE UNIQUE INDEX IF NOT EXISTS "fiscal_years_tenantId_name_key" ON "fiscal_years"("tenantId", "name");

-- Every lookup is "which period covers this date, for this tenant".
CREATE INDEX IF NOT EXISTS "fiscal_years_tenantId_startDate_endDate_idx" ON "fiscal_years"("tenantId", "startDate", "endDate");

ALTER TABLE "fiscal_years" DROP CONSTRAINT IF EXISTS "fiscal_years_tenantId_fkey";
ALTER TABLE "fiscal_years" ADD CONSTRAINT "fiscal_years_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-only audit trail. There is deliberately no UPDATE or DELETE path for
-- this table anywhere in the codebase; an audit trail that can be rewritten is
-- not one. This migration does not grant that at the database level -- the
-- application connects as the table owner -- so if this is ever hardened, do it
-- with a separate least-privilege role and a BEFORE UPDATE OR DELETE trigger,
-- not by trusting the application alone.
CREATE TABLE IF NOT EXISTS "audit_logs" (
    "id" TEXT NOT NULL,
    -- tenantId and userId are plain columns, NOT foreign keys, on purpose: the
    -- log must outlive the tenant or user it refers to, and a cascade would
    -- delete exactly the evidence of the deletion. Both are null for writes
    -- made outside a request, such as migrations and backfill scripts.
    "tenantId" TEXT,
    "userId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    -- Null for createMany/updateMany/deleteMany, which report only a count.
    "entityId" TEXT,
    "before" JSONB,
    "after" JSONB,
    "changes" JSONB,
    "requestId" TEXT,
    "method" TEXT,
    "route" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- "What happened in this tenant lately", the only read this table gets today.
CREATE INDEX IF NOT EXISTS "audit_logs_tenantId_createdAt_idx" ON "audit_logs"("tenantId", "createdAt");

-- "What happened to this one invoice", for a dispute over a single document.
CREATE INDEX IF NOT EXISTS "audit_logs_entityType_entityId_idx" ON "audit_logs"("entityType", "entityId");

-- "What did this user do", for the same question asked of a person.
CREATE INDEX IF NOT EXISTS "audit_logs_userId_createdAt_idx" ON "audit_logs"("userId", "createdAt");
