-- Phase 0, final gap: the GST heads and the round-off on the six document
-- types that did not have them.
--
-- `invoices` and `purchase_invoices` gained these columns in
-- 20261205140000_gst_tax_breakup. Quotations, sales orders, purchase orders,
-- credit notes, debit notes and delivery challans did not, and that left two
-- separate defects.
--
-- 1. A WRITE DEFECT, not just a reporting one. `computeDocumentTotals` returns
--    the GST heads for every document type, and each of these six services
--    passes its result straight into a nested Prisma `create`:
--
--        items: { create: totals.items }
--
--    Prisma rejects an unknown column outright, so with the heads computed and
--    the columns absent the entire write fails. Adding the columns is what
--    makes these document types saveable again.
--
-- 2. A credit note is a GSTR-1 document in its own right (table 9B), and a
--    debit note feeds GSTR-2 reconciliation. Without the heads split out,
--    neither can be reported, so the return they belong to cannot be filed
--    from this data.
--
-- Additive and fully defaulted: every column is NOT NULL DEFAULT 0 or
-- nullable, so existing rows are valid the moment the column appears and no
-- backfill is required for the migration itself to be safe. The heads on
-- historic rows are filled separately by
-- scripts/backfill-gst-split.cjs, which derives them from the stored
-- `taxAmount` so no customer-facing figure moves.
--
-- No column TYPE changes here, so the pgbouncer cached-plan step that
-- 20261205130000_money_to_decimal needed does not apply (see the deploy record
-- in docs/ACCOUNTING_ROADMAP.md).
--
-- See docs/ACCOUNTING_ROADMAP.md section 3 (F2).

-- ─── Line-level heads ──────────────────────────────────────────────────────
-- taxableValue is the line after discount and before tax, which is what the
-- HSN summary reports -- not `total`, which includes the tax.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'quotation_items',
    'sales_order_items',
    'purchase_order_items',
    'credit_note_items',
    'debit_note_items',
    'delivery_challan_items'
  ]
  LOOP
    EXECUTE format(
      'ALTER TABLE %I
         ADD COLUMN IF NOT EXISTS "taxableValue" DECIMAL(18,2) NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "cgstRate"     DECIMAL(9,4)  NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "cgstAmount"   DECIMAL(18,2) NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "sgstRate"     DECIMAL(9,4)  NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "sgstAmount"   DECIMAL(18,2) NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "igstRate"     DECIMAL(9,4)  NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "igstAmount"   DECIMAL(18,2) NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "cessRate"     DECIMAL(9,4)  NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "cessAmount"   DECIMAL(18,2) NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "uqc"          TEXT',
      t
    );
  END LOOP;
END $$;

-- ─── Document-level rounding and GST facts ─────────────────────────────────
-- roundOff: these types rounded their grand total to the rupee without
-- recording the difference, so `totalAmount != subTotal + taxAmount` on a
-- stored row -- the same defect section 2.1 found on invoices. Under double
-- entry that difference has to become a Round Off posting, so it has to be
-- stored.
--
-- isInterState is derived once, from the tenant's state code versus the place
-- of supply, and defaults to false: every live tenant is a local trader and
-- every historic document is intra-state, so the default reproduces the
-- existing figures instead of silently reclassifying them.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'quotations',
    'sales_orders',
    'purchase_orders',
    'credit_notes',
    'debit_notes',
    'delivery_challans'
  ]
  LOOP
    EXECUTE format(
      'ALTER TABLE %I
         ADD COLUMN IF NOT EXISTS "roundOff"      DECIMAL(18,2) NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS "placeOfSupply" TEXT,
         ADD COLUMN IF NOT EXISTS "supplyType"    TEXT    NOT NULL DEFAULT ''B2C_SMALL'',
         ADD COLUMN IF NOT EXISTS "reverseCharge" BOOLEAN NOT NULL DEFAULT false,
         ADD COLUMN IF NOT EXISTS "isExport"      BOOLEAN NOT NULL DEFAULT false,
         ADD COLUMN IF NOT EXISTS "isInterState"  BOOLEAN NOT NULL DEFAULT false',
      t
    );
  END LOOP;
END $$;
