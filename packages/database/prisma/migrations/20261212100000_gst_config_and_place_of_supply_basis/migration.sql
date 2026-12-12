-- Phase 2, workstream 1: the tenant's GST configuration, and the place-of-supply
-- determination made durable.
--
-- TWO THINGS, BOTH ADDITIVE AND BOTH DEFAULTED.
--
-- 1. TENANT GST CONFIGURATION
--    A return generator needs facts about the tenant that no document carries.
--
--    aggregateTurnover decides the HSN digit obligation -- 4 digits up to 5
--    crore, 6 above it. It is the tenant's turnover and not the invoice value,
--    which is the rule most people get wrong. NULL means unknown, and the
--    engine then demands 6: six satisfies a four-digit obligation, while four
--    against a six-digit obligation is a rejected return. Unknown must round
--    up, so NULL is a safe default rather than a lazy one.
--
--    compositionScheme is the one that changes behaviour rather than
--    presentation: a composition dealer files CMP-08 and never GSTR-1, and
--    must not charge GST on an invoice at all. A generator has to refuse for
--    them, not produce an empty return.
--
-- 2. placeOfSupplyBasis ON EVERY DOCUMENT TYPE
--    The engine's resolveSupplyPlace has always returned a `basis` saying WHY
--    a supply is intra- or inter-state, and every write path threw it away.
--    That mattered because "inter-state" and "we could not tell where this
--    went" both leave isInterState false, and a GSTR-1 generator must file the
--    first and refuse the second.
--
--    It was reconstructable -- the engine returns a NULL place of supply
--    exactly when it could not determine one -- and the rate-slab register
--    does reconstruct it. But a reconstruction can drift from the rule that
--    produced it and a stored value cannot, and the reconstruction has to be
--    repeated in every reader. So it is stored.
--
-- THE DEFAULT IS 'UNKNOWN', AND THAT IS DELIBERATE.
-- Every existing row gets 'UNKNOWN' rather than a backfilled guess. A default
-- of 'STATES_MATCH' would have been tidier and would have asserted something
-- untrue about 182 historic documents: that somebody determined their place of
-- supply. The backfill that fills these in correctly is a separate, reviewable
-- step (scripts/backfill-place-of-supply-basis.cjs), and until it runs the
-- honest value is UNKNOWN.
--
-- SAFETY. Every statement adds a column with a default. No column changes
-- type, so the pgbouncer cached-plan failure of 7 December does not apply.
-- Nothing is dropped and no existing value is rewritten.

-- ─── 1. Tenant GST configuration ────────────────────────────────────────────
ALTER TABLE "tenants"
  ADD COLUMN IF NOT EXISTS "aggregateTurnover" DECIMAL(18,2),
  ADD COLUMN IF NOT EXISTS "filingFrequency"   TEXT    NOT NULL DEFAULT 'MONTHLY',
  ADD COLUMN IF NOT EXISTS "compositionScheme" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "eInvoiceEnabled"   BOOLEAN NOT NULL DEFAULT false;

-- ─── 2. The place-of-supply determination, on all eight document types ──────
ALTER TABLE "invoices"
  ADD COLUMN IF NOT EXISTS "placeOfSupplyBasis" TEXT NOT NULL DEFAULT 'UNKNOWN';

ALTER TABLE "purchase_invoices"
  ADD COLUMN IF NOT EXISTS "placeOfSupplyBasis" TEXT NOT NULL DEFAULT 'UNKNOWN';

ALTER TABLE "credit_notes"
  ADD COLUMN IF NOT EXISTS "placeOfSupplyBasis" TEXT NOT NULL DEFAULT 'UNKNOWN';

ALTER TABLE "debit_notes"
  ADD COLUMN IF NOT EXISTS "placeOfSupplyBasis" TEXT NOT NULL DEFAULT 'UNKNOWN';

ALTER TABLE "quotations"
  ADD COLUMN IF NOT EXISTS "placeOfSupplyBasis" TEXT NOT NULL DEFAULT 'UNKNOWN';

ALTER TABLE "sales_orders"
  ADD COLUMN IF NOT EXISTS "placeOfSupplyBasis" TEXT NOT NULL DEFAULT 'UNKNOWN';

ALTER TABLE "purchase_orders"
  ADD COLUMN IF NOT EXISTS "placeOfSupplyBasis" TEXT NOT NULL DEFAULT 'UNKNOWN';

ALTER TABLE "delivery_challans"
  ADD COLUMN IF NOT EXISTS "placeOfSupplyBasis" TEXT NOT NULL DEFAULT 'UNKNOWN';
