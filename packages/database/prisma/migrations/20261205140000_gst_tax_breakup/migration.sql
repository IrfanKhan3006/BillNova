-- Phase 0 / F2: a tax model that can actually produce a GST return.
--
-- Before this, a line carried one blended `taxRate` and `taxAmount`. GSTR-1
-- needs, per line: the taxable value, CGST/SGST/IGST/cess split out, the place
-- of supply, the supply type, the reverse-charge flag, and HSN/SAC with its
-- Unit Quantity Code. Whether a supply is intra- or inter-state decides
-- CGST+SGST versus IGST, and that is derived from the seller's state code
-- against the place of supply -- so it is stored once on the document rather
-- than re-decided by each layer that reads it.
--
-- See docs/ACCOUNTING_ROADMAP.md section 3 (F2).
--
-- Every column is additive with a default, so existing rows are untouched and
-- keep their current `taxRate`/`taxAmount`, which remain the rate slab and the
-- total of the heads below. A separate backfill derives the split for existing
-- documents once the tenant's and customer's state codes are known.

-- Place of supply needs the customer's state, which was never captured.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "stateCode" TEXT;

-- invoices: document level
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "placeOfSupply" TEXT;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "supplyType" TEXT NOT NULL DEFAULT 'B2C_SMALL';
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "reverseCharge" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "isExport" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "isInterState" BOOLEAN NOT NULL DEFAULT false;

-- purchase_invoices: document level
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "placeOfSupply" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "supplyType" TEXT NOT NULL DEFAULT 'B2C_SMALL';
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "reverseCharge" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "isExport" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "isInterState" BOOLEAN NOT NULL DEFAULT false;

-- invoice_items: line level
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "taxableValue" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "cgstRate" DECIMAL(9, 4) NOT NULL DEFAULT 0;
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "cgstAmount" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "sgstRate" DECIMAL(9, 4) NOT NULL DEFAULT 0;
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "sgstAmount" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "igstRate" DECIMAL(9, 4) NOT NULL DEFAULT 0;
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "igstAmount" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "cessRate" DECIMAL(9, 4) NOT NULL DEFAULT 0;
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "cessAmount" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "invoice_items" ADD COLUMN IF NOT EXISTS "uqc" TEXT;

-- purchase_invoice_items: line level
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "taxableValue" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "cgstRate" DECIMAL(9, 4) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "cgstAmount" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "sgstRate" DECIMAL(9, 4) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "sgstAmount" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "igstRate" DECIMAL(9, 4) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "igstAmount" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "cessRate" DECIMAL(9, 4) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "cessAmount" DECIMAL(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoice_items" ADD COLUMN IF NOT EXISTS "uqc" TEXT;
