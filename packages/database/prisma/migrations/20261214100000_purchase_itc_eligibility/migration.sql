-- Phase 3: input-credit eligibility on supplier bills.
--
-- Additive, with a default, so existing rows need no backfill and no type
-- changes: the pgbouncer cached-plan trap does not apply.
--
-- TRUE rather than NULL-or-false, deliberately. A purchase invoice here
-- creates stock movements -- it is goods bought to resell -- and credit on
-- stock-in-trade is the ordinary case. Every row that already exists was
-- posted with its tax debited to input GST, so TRUE is also the only value
-- that describes what is already in the ledger. Picking FALSE would make the
-- flag disagree with every journal entry written before today.
ALTER TABLE "purchase_invoices"
  ADD COLUMN IF NOT EXISTS "itcEligible" BOOLEAN NOT NULL DEFAULT true;
