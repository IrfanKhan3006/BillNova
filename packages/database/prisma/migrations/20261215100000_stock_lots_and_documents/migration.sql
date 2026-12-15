-- Phase 3 stock: tracking policy, line-level inventory dimensions, and the
-- transfer / adjustment / journal document.
--
-- All additive. Every existing line gets null dimensions, which is the honest
-- value: no document could supply them before now.

-- 1. Product: how closely it is tracked, and when to reorder.
ALTER TABLE "products" ADD COLUMN "trackingMode" TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE "products" ADD COLUMN "tracksExpiry" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "products" ADD COLUMN "reorderLevel" DECIMAL(18,4);
ALTER TABLE "products" ADD COLUMN "reorderQuantity" DECIMAL(18,4);

-- 2. The line-level dimensions. StockMovement has carried these since Phase 0
--    but no document line could supply them.
ALTER TABLE "invoice_items" ADD COLUMN "warehouseId" TEXT;
ALTER TABLE "invoice_items" ADD COLUMN "batchNumber" TEXT;
ALTER TABLE "invoice_items" ADD COLUMN "serialNumber" TEXT;
ALTER TABLE "invoice_items" ADD COLUMN "expiryDate" TIMESTAMP(3);

ALTER TABLE "purchase_invoice_items" ADD COLUMN "warehouseId" TEXT;
ALTER TABLE "purchase_invoice_items" ADD COLUMN "batchNumber" TEXT;
ALTER TABLE "purchase_invoice_items" ADD COLUMN "serialNumber" TEXT;
ALTER TABLE "purchase_invoice_items" ADD COLUMN "expiryDate" TIMESTAMP(3);

ALTER TABLE "delivery_challan_items" ADD COLUMN "warehouseId" TEXT;
ALTER TABLE "delivery_challan_items" ADD COLUMN "batchNumber" TEXT;
ALTER TABLE "delivery_challan_items" ADD COLUMN "serialNumber" TEXT;
ALTER TABLE "delivery_challan_items" ADD COLUMN "expiryDate" TIMESTAMP(3);

ALTER TABLE "credit_note_items" ADD COLUMN "warehouseId" TEXT;
ALTER TABLE "credit_note_items" ADD COLUMN "batchNumber" TEXT;
ALTER TABLE "credit_note_items" ADD COLUMN "serialNumber" TEXT;
ALTER TABLE "credit_note_items" ADD COLUMN "expiryDate" TIMESTAMP(3);

ALTER TABLE "debit_note_items" ADD COLUMN "warehouseId" TEXT;
ALTER TABLE "debit_note_items" ADD COLUMN "batchNumber" TEXT;
ALTER TABLE "debit_note_items" ADD COLUMN "serialNumber" TEXT;
ALTER TABLE "debit_note_items" ADD COLUMN "expiryDate" TIMESTAMP(3);

-- 3. Transfers, adjustments and stock journals.
CREATE TABLE "stock_documents" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "number" TEXT NOT NULL,
  "date" TIMESTAMP(3) NOT NULL,
  "fromWarehouseId" TEXT,
  "toWarehouseId" TEXT,
  "reason" TEXT,
  "narration" TEXT,
  "postedAt" TIMESTAMP(3),
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "deletedAt" TIMESTAMP(3),
  CONSTRAINT "stock_documents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "stock_documents_tenantId_type_number_key"
  ON "stock_documents"("tenantId", "type", "number");
CREATE INDEX "stock_documents_tenantId_date_idx"
  ON "stock_documents"("tenantId", "date");

CREATE TABLE "stock_document_items" (
  "id" TEXT NOT NULL,
  "stockDocumentId" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "quantity" DECIMAL(18,4) NOT NULL,
  "rate" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "batchNumber" TEXT,
  "serialNumber" TEXT,
  "expiryDate" TIMESTAMP(3),
  "narration" TEXT,
  CONSTRAINT "stock_document_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "stock_document_items_stockDocumentId_idx"
  ON "stock_document_items"("stockDocumentId");

ALTER TABLE "stock_documents" ADD CONSTRAINT "stock_documents_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_documents" ADD CONSTRAINT "stock_documents_fromWarehouseId_fkey"
  FOREIGN KEY ("fromWarehouseId") REFERENCES "warehouses"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "stock_documents" ADD CONSTRAINT "stock_documents_toWarehouseId_fkey"
  FOREIGN KEY ("toWarehouseId") REFERENCES "warehouses"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "stock_document_items" ADD CONSTRAINT "stock_document_items_stockDocumentId_fkey"
  FOREIGN KEY ("stockDocumentId") REFERENCES "stock_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_document_items" ADD CONSTRAINT "stock_document_items_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
