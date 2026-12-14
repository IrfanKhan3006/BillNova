-- Cheques, including post-dated ones.
--
-- A PDC deliberately has no journal entry: it is held in this table in PDC
-- status until its date arrives. Everything else about this migration is
-- additive, so existing payments are untouched.

ALTER TYPE "PaymentMethod" ADD VALUE IF NOT EXISTS 'CHEQUE';

CREATE TABLE "cheque_instruments" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "direction" TEXT NOT NULL,
  "chequeNumber" TEXT NOT NULL,
  "instrumentDate" TIMESTAMP(3) NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "drawnOnBank" TEXT,
  "bankAccountId" TEXT,
  "customerId" TEXT,
  "vendorId" TEXT,
  "invoiceId" TEXT,
  "purchaseInvoiceId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "clearedOn" TIMESTAMP(3),
  "bounceReason" TEXT,
  "paymentId" TEXT,
  "purchasePaymentId" TEXT,
  "notes" TEXT,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "deletedAt" TIMESTAMP(3),
  CONSTRAINT "cheque_instruments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cheque_instruments_paymentId_key"
  ON "cheque_instruments"("paymentId");
CREATE UNIQUE INDEX "cheque_instruments_purchasePaymentId_key"
  ON "cheque_instruments"("purchasePaymentId");
CREATE UNIQUE INDEX "cheque_instruments_tenant_number_party_key"
  ON "cheque_instruments"("tenantId", "direction", "chequeNumber", "customerId", "vendorId");
CREATE INDEX "cheque_instruments_tenantId_status_idx"
  ON "cheque_instruments"("tenantId", "status");
CREATE INDEX "cheque_instruments_tenantId_instrumentDate_idx"
  ON "cheque_instruments"("tenantId", "instrumentDate");

ALTER TABLE "cheque_instruments" ADD CONSTRAINT "cheque_instruments_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cheque_instruments" ADD CONSTRAINT "cheque_instruments_bankAccountId_fkey"
  FOREIGN KEY ("bankAccountId") REFERENCES "bank_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "cheque_instruments" ADD CONSTRAINT "cheque_instruments_customerId_fkey"
  FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "cheque_instruments" ADD CONSTRAINT "cheque_instruments_vendorId_fkey"
  FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "cheque_instruments" ADD CONSTRAINT "cheque_instruments_invoiceId_fkey"
  FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "cheque_instruments" ADD CONSTRAINT "cheque_instruments_purchaseInvoiceId_fkey"
  FOREIGN KEY ("purchaseInvoiceId") REFERENCES "purchase_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "cheque_instruments" ADD CONSTRAINT "cheque_instruments_paymentId_fkey"
  FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "cheque_instruments" ADD CONSTRAINT "cheque_instruments_purchasePaymentId_fkey"
  FOREIGN KEY ("purchasePaymentId") REFERENCES "purchase_payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
