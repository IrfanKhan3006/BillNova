-- Phase 0 / F1: money and quantities move from Float (IEEE-754 double) to
-- exact DECIMAL.
--
-- Why: double-entry bookkeeping requires sum(debits) = sum(credits) exactly.
-- Binary floating point cannot represent 0.1, so sums drift and a Trial
-- Balance shows residuals like 1e-9 -- the first thing an accountant rejects.
-- See docs/ACCOUNTING_ROADMAP.md section 3 (F1).
--
-- Scales:
--   amounts     DECIMAL(18, 2)  paise
--   rates       DECIMAL(9, 4)   tax and discount percentages
--   quantities  DECIMAL(18, 4)  fractional units (1.5 kg), previously Int
--
-- Widening a double to DECIMAL is value-preserving in Postgres for the
-- magnitudes stored here, and Int -> DECIMAL is lossless. Existing rows keep
-- their values; no figure is restated. Verify with
-- scripts/verify-decimal-migration.cjs before and after.

ALTER TABLE "tenants" ALTER COLUMN "planPrice" TYPE DECIMAL(18, 2);
ALTER TABLE "customers" ALTER COLUMN "outstandingBalance" TYPE DECIMAL(18, 2);
ALTER TABLE "products" ALTER COLUMN "salesPrice" TYPE DECIMAL(18, 2);
ALTER TABLE "products" ALTER COLUMN "purchasePrice" TYPE DECIMAL(18, 2);
ALTER TABLE "products" ALTER COLUMN "taxRate" TYPE DECIMAL(9, 4);
ALTER TABLE "products" ALTER COLUMN "stock" TYPE DECIMAL(18, 4);
ALTER TABLE "invoices" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "invoices" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "invoices" ALTER COLUMN "subTotal" TYPE DECIMAL(18, 2);
ALTER TABLE "invoices" ALTER COLUMN "roundOff" TYPE DECIMAL(18, 2);
ALTER TABLE "invoices" ALTER COLUMN "totalAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "invoices" ALTER COLUMN "amountPaid" TYPE DECIMAL(18, 2);
ALTER TABLE "invoices" ALTER COLUMN "amountDue" TYPE DECIMAL(18, 2);
ALTER TABLE "invoice_items" ALTER COLUMN "qty" TYPE DECIMAL(18, 4);
ALTER TABLE "invoice_items" ALTER COLUMN "price" TYPE DECIMAL(18, 2);
ALTER TABLE "invoice_items" ALTER COLUMN "taxRate" TYPE DECIMAL(9, 4);
ALTER TABLE "invoice_items" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "invoice_items" ALTER COLUMN "discountRate" TYPE DECIMAL(9, 4);
ALTER TABLE "invoice_items" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "invoice_items" ALTER COLUMN "total" TYPE DECIMAL(18, 2);
ALTER TABLE "payments" ALTER COLUMN "amount" TYPE DECIMAL(18, 2);
ALTER TABLE "vendors" ALTER COLUMN "outstandingBalance" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoices" ALTER COLUMN "subTotal" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoices" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoices" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoices" ALTER COLUMN "roundOff" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoices" ALTER COLUMN "totalAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoices" ALTER COLUMN "amountPaid" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoices" ALTER COLUMN "amountDue" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoice_items" ALTER COLUMN "qty" TYPE DECIMAL(18, 4);
ALTER TABLE "purchase_invoice_items" ALTER COLUMN "price" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoice_items" ALTER COLUMN "taxRate" TYPE DECIMAL(9, 4);
ALTER TABLE "purchase_invoice_items" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoice_items" ALTER COLUMN "discountRate" TYPE DECIMAL(9, 4);
ALTER TABLE "purchase_invoice_items" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_invoice_items" ALTER COLUMN "total" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_payments" ALTER COLUMN "amount" TYPE DECIMAL(18, 2);
ALTER TABLE "quotations" ALTER COLUMN "subTotal" TYPE DECIMAL(18, 2);
ALTER TABLE "quotations" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "quotations" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "quotations" ALTER COLUMN "totalAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "quotation_items" ALTER COLUMN "qty" TYPE DECIMAL(18, 4);
ALTER TABLE "quotation_items" ALTER COLUMN "price" TYPE DECIMAL(18, 2);
ALTER TABLE "quotation_items" ALTER COLUMN "taxRate" TYPE DECIMAL(9, 4);
ALTER TABLE "quotation_items" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "quotation_items" ALTER COLUMN "discountRate" TYPE DECIMAL(9, 4);
ALTER TABLE "quotation_items" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "quotation_items" ALTER COLUMN "total" TYPE DECIMAL(18, 2);
ALTER TABLE "sales_orders" ALTER COLUMN "subTotal" TYPE DECIMAL(18, 2);
ALTER TABLE "sales_orders" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "sales_orders" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "sales_orders" ALTER COLUMN "totalAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "sales_order_items" ALTER COLUMN "qty" TYPE DECIMAL(18, 4);
ALTER TABLE "sales_order_items" ALTER COLUMN "price" TYPE DECIMAL(18, 2);
ALTER TABLE "sales_order_items" ALTER COLUMN "taxRate" TYPE DECIMAL(9, 4);
ALTER TABLE "sales_order_items" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "sales_order_items" ALTER COLUMN "discountRate" TYPE DECIMAL(9, 4);
ALTER TABLE "sales_order_items" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "sales_order_items" ALTER COLUMN "total" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_orders" ALTER COLUMN "subTotal" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_orders" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_orders" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_orders" ALTER COLUMN "totalAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_order_items" ALTER COLUMN "qty" TYPE DECIMAL(18, 4);
ALTER TABLE "purchase_order_items" ALTER COLUMN "price" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_order_items" ALTER COLUMN "taxRate" TYPE DECIMAL(9, 4);
ALTER TABLE "purchase_order_items" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_order_items" ALTER COLUMN "discountRate" TYPE DECIMAL(9, 4);
ALTER TABLE "purchase_order_items" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "purchase_order_items" ALTER COLUMN "total" TYPE DECIMAL(18, 2);
ALTER TABLE "credit_notes" ALTER COLUMN "subTotal" TYPE DECIMAL(18, 2);
ALTER TABLE "credit_notes" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "credit_notes" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "credit_notes" ALTER COLUMN "totalAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "credit_notes" ALTER COLUMN "appliedToInvoice" TYPE DECIMAL(18, 2);
ALTER TABLE "credit_note_items" ALTER COLUMN "qty" TYPE DECIMAL(18, 4);
ALTER TABLE "credit_note_items" ALTER COLUMN "price" TYPE DECIMAL(18, 2);
ALTER TABLE "credit_note_items" ALTER COLUMN "taxRate" TYPE DECIMAL(9, 4);
ALTER TABLE "credit_note_items" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "credit_note_items" ALTER COLUMN "discountRate" TYPE DECIMAL(9, 4);
ALTER TABLE "credit_note_items" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "credit_note_items" ALTER COLUMN "total" TYPE DECIMAL(18, 2);
ALTER TABLE "debit_notes" ALTER COLUMN "subTotal" TYPE DECIMAL(18, 2);
ALTER TABLE "debit_notes" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "debit_notes" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "debit_notes" ALTER COLUMN "totalAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "debit_notes" ALTER COLUMN "appliedToInvoice" TYPE DECIMAL(18, 2);
ALTER TABLE "debit_note_items" ALTER COLUMN "qty" TYPE DECIMAL(18, 4);
ALTER TABLE "debit_note_items" ALTER COLUMN "price" TYPE DECIMAL(18, 2);
ALTER TABLE "debit_note_items" ALTER COLUMN "taxRate" TYPE DECIMAL(9, 4);
ALTER TABLE "debit_note_items" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "debit_note_items" ALTER COLUMN "discountRate" TYPE DECIMAL(9, 4);
ALTER TABLE "debit_note_items" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "debit_note_items" ALTER COLUMN "total" TYPE DECIMAL(18, 2);
ALTER TABLE "delivery_challans" ALTER COLUMN "subTotal" TYPE DECIMAL(18, 2);
ALTER TABLE "delivery_challans" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "delivery_challans" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "delivery_challans" ALTER COLUMN "totalAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "delivery_challan_items" ALTER COLUMN "qty" TYPE DECIMAL(18, 4);
ALTER TABLE "delivery_challan_items" ALTER COLUMN "price" TYPE DECIMAL(18, 2);
ALTER TABLE "delivery_challan_items" ALTER COLUMN "taxRate" TYPE DECIMAL(9, 4);
ALTER TABLE "delivery_challan_items" ALTER COLUMN "taxAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "delivery_challan_items" ALTER COLUMN "discountRate" TYPE DECIMAL(9, 4);
ALTER TABLE "delivery_challan_items" ALTER COLUMN "discountAmount" TYPE DECIMAL(18, 2);
ALTER TABLE "delivery_challan_items" ALTER COLUMN "total" TYPE DECIMAL(18, 2);
ALTER TABLE "sales_order_items" ALTER COLUMN "deliveredQty" TYPE DECIMAL(18, 4);
ALTER TABLE "purchase_order_items" ALTER COLUMN "receivedQty" TYPE DECIMAL(18, 4);
