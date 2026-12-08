-- Phase 1: the ledger.
--
-- The persistence behind `packages/billing-engine`. Until now the engine could
-- compute a balanced journal entry in memory and prove it balanced, but there
-- was nowhere to put one: `postDocument` was called only from its own test.
-- These six tables are where the answer gets written down.
--
-- They mirror the in-memory types in billing-engine/src/ledger.ts field for
-- field, so adding them changed no line of the posting rulebook.
--
-- Two decisions are baked into the shape and are expensive to reverse:
--
--   1. Parties are a dimension, not a ledger. One DEBTORS and one CREDITORS
--      control ledger, with journal_lines."partyId" saying which customer or
--      vendor a line belongs to. TallyPrime instead gives every party its own
--      ledger under Sundry Debtors. The control-ledger shape keeps the chart
--      independent of customer CRUD and keeps the Trial Balance from growing
--      with the customer list; ageing and party statements are a GROUP BY on
--      "partyId", which is indexed for it.
--
--   2. A posted entry is immutable. Nothing in the API updates or deletes a
--      journal_line. A document that changes is re-posted as a new revision
--      and the entry it supersedes is reversed by a mirror-image entry that
--      stays in the books. Enforced by the unique index on
--      (tenantId, sourceType, sourceId, revision) plus "supersededById",
--      not by discipline.
--
-- Entirely additive: six new tables and one defaulted boolean on `tenants`.
-- No existing column changes type, so the pgbouncer cached-plan step that
-- 20261205130000_money_to_decimal needed does not apply here.
--
-- See docs/ACCOUNTING_ROADMAP.md section 4.

-- ─── The gate ──────────────────────────────────────────────────────────────
-- Posting is NOT gated. Every tenant's documents post from the moment this
-- ships, so the ledger is complete and the backfill is real. This flag only
-- decides whether a tenant can SEE the statements, because the default chart
-- of accounts has not been reviewed by a practising CA (roadmap R6).
ALTER TABLE "tenants"
  ADD COLUMN IF NOT EXISTS "accountingEnabled" BOOLEAN NOT NULL DEFAULT false;

-- ─── Chart of accounts ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "ledger_groups" (
  "id"         TEXT NOT NULL,
  "tenantId"   TEXT NOT NULL,
  "code"       TEXT NOT NULL,
  "name"       TEXT NOT NULL,
  -- ASSET | LIABILITY | INCOME | EXPENSE | EQUITY. An explicit column rather
  -- than something inferred by walking to the root: a tenant adding a
  -- sub-group would otherwise be able to make the statements mis-file a
  -- balance silently.
  "nature"     TEXT NOT NULL,
  "parentId"   TEXT,
  "isReserved" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder"  INTEGER NOT NULL DEFAULT 0,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  TIMESTAMP(3) NOT NULL,

  CONSTRAINT "ledger_groups_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ledger_groups_tenantId_code_key"
  ON "ledger_groups" ("tenantId", "code");
CREATE INDEX IF NOT EXISTS "ledger_groups_tenantId_parentId_idx"
  ON "ledger_groups" ("tenantId", "parentId");

CREATE TABLE IF NOT EXISTS "ledgers" (
  "id"             TEXT NOT NULL,
  "tenantId"       TEXT NOT NULL,
  "code"           TEXT NOT NULL,
  "name"           TEXT NOT NULL,
  "groupId"        TEXT NOT NULL,
  "nature"         TEXT NOT NULL,
  -- True for DEBTORS and CREDITORS. The accounting service refuses a line on
  -- one of these without a partyId, which is what stops a balance vanishing
  -- into an unattributed bucket in the ageing.
  "isPartyLedger"  BOOLEAN NOT NULL DEFAULT false,
  "isReserved"     BOOLEAN NOT NULL DEFAULT false,
  "sortOrder"      INTEGER NOT NULL DEFAULT 0,
  -- The tenant's input. The record is the OPENING_BALANCE voucher posted from
  -- it, so the statements have exactly one summing path.
  "openingBalance" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "isActive"       BOOLEAN NOT NULL DEFAULT true,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL,
  "deletedAt"      TIMESTAMP(3),

  CONSTRAINT "ledgers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ledgers_tenantId_code_key"
  ON "ledgers" ("tenantId", "code");
CREATE INDEX IF NOT EXISTS "ledgers_tenantId_groupId_idx"
  ON "ledgers" ("tenantId", "groupId");

-- ─── Vouchers and entries ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "vouchers" (
  "id"          TEXT NOT NULL,
  "tenantId"    TEXT NOT NULL,
  -- SALES | PURCHASE | RECEIPT | PAYMENT | CREDIT_NOTE | DEBIT_NOTE
  --   | JOURNAL | CONTRA | OPENING_BALANCE
  "type"        TEXT NOT NULL,
  -- For a voucher raised from a document this is the document's own number, so
  -- the Day Book and the bill agree. A manual voucher draws from number_series.
  "number"      TEXT NOT NULL,
  "date"        TIMESTAMP(3) NOT NULL,
  "narration"   TEXT,
  "isManual"    BOOLEAN NOT NULL DEFAULT false,
  "createdById" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL,
  "deletedAt"   TIMESTAMP(3),

  CONSTRAINT "vouchers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "vouchers_tenantId_type_number_key"
  ON "vouchers" ("tenantId", "type", "number");
CREATE INDEX IF NOT EXISTS "vouchers_tenantId_date_idx"
  ON "vouchers" ("tenantId", "date");

CREATE TABLE IF NOT EXISTS "journal_entries" (
  "id"          TEXT NOT NULL,
  "tenantId"    TEXT NOT NULL,
  "voucherId"   TEXT NOT NULL,
  "sourceType"  TEXT NOT NULL,
  "sourceId"    TEXT NOT NULL,
  "revision"    INTEGER NOT NULL DEFAULT 1,
  "date"        TIMESTAMP(3) NOT NULL,
  -- Stored rather than derived, and redundant by construction: the engine will
  -- not return an entry whose sides differ. That is the point -- a stored pair
  -- lets a reconciliation query find a corrupt entry without re-summing every
  -- line, and makes "did this balance when it was written" answerable later.
  "totalDebit"  DECIMAL(18,2) NOT NULL,
  "totalCredit" DECIMAL(18,2) NOT NULL,
  "supersededById" TEXT,
  "supersededAt"   TIMESTAMP(3),
  "isReversal"     BOOLEAN NOT NULL DEFAULT false,
  "createdById"    TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "journal_entries_pkey" PRIMARY KEY ("id")
);

-- Idempotency, as section 4 requires: re-posting the same document at the same
-- revision is refused by the database rather than caught in code.
CREATE UNIQUE INDEX IF NOT EXISTS "journal_entries_tenantId_sourceType_sourceId_revision_key"
  ON "journal_entries" ("tenantId", "sourceType", "sourceId", "revision");
CREATE UNIQUE INDEX IF NOT EXISTS "journal_entries_supersededById_key"
  ON "journal_entries" ("supersededById");
CREATE INDEX IF NOT EXISTS "journal_entries_tenantId_date_idx"
  ON "journal_entries" ("tenantId", "date");
CREATE INDEX IF NOT EXISTS "journal_entries_tenantId_sourceType_sourceId_idx"
  ON "journal_entries" ("tenantId", "sourceType", "sourceId");

CREATE TABLE IF NOT EXISTS "journal_lines" (
  "id"         TEXT NOT NULL,
  "tenantId"   TEXT NOT NULL,
  "entryId"    TEXT NOT NULL,
  "ledgerId"   TEXT NOT NULL,
  -- Denormalised from the ledger so a statement query needs no join.
  "ledgerCode" TEXT NOT NULL,
  -- Both columns present, exactly one non-zero. A single signed amount would
  -- be shorter but it makes an unbalanced entry representable in a way a Trial
  -- Balance cannot show, and it is not what a CA reads.
  "debit"      DECIMAL(18,2) NOT NULL DEFAULT 0,
  "credit"     DECIMAL(18,2) NOT NULL DEFAULT 0,
  "partyId"    TEXT,
  "costCentre" TEXT,
  "narration"  TEXT,
  "sortOrder"  INTEGER NOT NULL DEFAULT 0,
  "date"       TIMESTAMP(3) NOT NULL,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "journal_lines_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "journal_lines_tenantId_ledgerId_date_idx"
  ON "journal_lines" ("tenantId", "ledgerId", "date");
CREATE INDEX IF NOT EXISTS "journal_lines_tenantId_partyId_idx"
  ON "journal_lines" ("tenantId", "partyId");
CREATE INDEX IF NOT EXISTS "journal_lines_entryId_idx"
  ON "journal_lines" ("entryId");

-- ─── Per-tenant posting map ────────────────────────────────────────────────
-- The rulebook is written against semantic slots, never ledger codes, so a
-- tenant with their own chart changes rows here rather than anything in the
-- engine. A missing row falls back to DEFAULT_POSTING_MAP, so a tenant on the
-- default chart needs no rows at all.
CREATE TABLE IF NOT EXISTS "posting_map_entries" (
  "id"         TEXT NOT NULL,
  "tenantId"   TEXT NOT NULL,
  "slot"       TEXT NOT NULL,
  "ledgerCode" TEXT NOT NULL,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  TIMESTAMP(3) NOT NULL,

  CONSTRAINT "posting_map_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "posting_map_entries_tenantId_slot_key"
  ON "posting_map_entries" ("tenantId", "slot");

-- ─── Foreign keys ──────────────────────────────────────────────────────────
-- journal_lines -> journal_entries cascades: an entry is never deleted in
-- normal operation, but if one is removed administratively its lines must not
-- outlive it as orphans that a Trial Balance would still sum.

ALTER TABLE "ledger_groups"
  ADD CONSTRAINT "ledger_groups_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ledger_groups"
  ADD CONSTRAINT "ledger_groups_parentId_fkey"
  FOREIGN KEY ("parentId") REFERENCES "ledger_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ledgers"
  ADD CONSTRAINT "ledgers_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ledgers"
  ADD CONSTRAINT "ledgers_groupId_fkey"
  FOREIGN KEY ("groupId") REFERENCES "ledger_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "vouchers"
  ADD CONSTRAINT "vouchers_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "journal_entries"
  ADD CONSTRAINT "journal_entries_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_entries"
  ADD CONSTRAINT "journal_entries_voucherId_fkey"
  FOREIGN KEY ("voucherId") REFERENCES "vouchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_entries"
  ADD CONSTRAINT "journal_entries_supersededById_fkey"
  FOREIGN KEY ("supersededById") REFERENCES "journal_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "journal_lines"
  ADD CONSTRAINT "journal_lines_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_lines"
  ADD CONSTRAINT "journal_lines_entryId_fkey"
  FOREIGN KEY ("entryId") REFERENCES "journal_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "journal_lines"
  ADD CONSTRAINT "journal_lines_ledgerId_fkey"
  FOREIGN KEY ("ledgerId") REFERENCES "ledgers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "posting_map_entries"
  ADD CONSTRAINT "posting_map_entries_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
