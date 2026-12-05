-- Records the rupee-rounding difference on a document, so that
--   totalAmount = subTotal + taxAmount + roundOff
-- always holds and the document can be posted as a balanced double-entry
-- voucher with the difference booked to a Round Off ledger.
--
-- Previously the invoice service rounded the grand total but stored subTotal
-- and taxAmount unrounded, so the difference was silently lost. See
-- docs/ACCOUNTING_ROADMAP.md section 2.1.
--
-- Additive, defaulted, non-nullable: safe on existing rows, which get 0.
-- The companion backfill then recomputes the correct value for rows whose
-- stored total does not reconcile.

ALTER TABLE "invoices"
  ADD COLUMN IF NOT EXISTS "roundOff" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "purchase_invoices"
  ADD COLUMN IF NOT EXISTS "roundOff" DOUBLE PRECISION NOT NULL DEFAULT 0;
