-- Phase 0 / F3: stock becomes a ledger instead of a counter.
--
-- Before this, on-hand stock was one mutable column, `products.stock`,
-- written with `{ stock: { decrement: qty } }` as a bill was saved. Each write
-- overwrote the previous value, so there was no movement history -- and
-- therefore no stock valuation, no as-on-date stock, no batch or expiry, no
-- warehouse, and no way to tie inventory to the Balance Sheet. It also made
-- double-deduction a live hazard: the invoice raised from a dispatched
-- delivery challan has to be *told*, out of band, not to deduct the same
-- quantity again (`skipStockMovement`), because nothing recorded that the
-- challan had already moved it.
--
-- `stock_movements` is append-only: nothing updates or deletes a row, and a
-- mistake is corrected by appending its reverse, exactly as a posted journal
-- entry is (F4). On-hand is derived as `SUM(quantity)` -- hence the signed
-- quantity rather than a quantity-plus-direction pair, which could contradict
-- itself. Every row names the document that caused it (`sourceType`,
-- `sourceId`), so any stock figure leads back to its paperwork.
--
-- `products.stock` is deliberately NOT dropped: the product list, the billing
-- form and the reports all read it. It stays as a derived cache that
-- `StockService.recomputeOnHand` can rebuild from these rows at any time.
--
-- `warehouses` lands minimal and unused. Warehouses and transfers are Phase 3;
-- only the dimension a movement needs is added now, so movements recorded
-- from today stay usable and nothing has to be backfilled later.
--
-- See docs/ACCOUNTING_ROADMAP.md section 3 (F3).
--
-- SAFETY: purely additive. Two new tables and no change to any existing
-- column, so existing rows are untouched and existing code keeps working
-- unchanged. Quantities are DECIMAL(18,4) and amounts DECIMAL(18,2), matching
-- the Decimal migration (`20261205...`); no Int or Float is introduced.
--
-- AFTER APPLYING: existing products have no movements, so their derived
-- on-hand would be zero while the cache shows the real figure. Seed one
-- OPENING movement per product from the current `products.stock`, which is
-- what `StockService.seedOpeningBalances` does, before anything reads a
-- derived figure. That baseline is not written here, because it is a data
-- decision per tenant and belongs in a reviewable, re-runnable script.

CREATE TABLE IF NOT EXISTS "warehouses" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "address" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "warehouses_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "warehouses_tenantId_fkey"
        FOREIGN KEY ("tenantId") REFERENCES "tenants" ("id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "stock_movements" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "warehouseId" TEXT,
    -- Signed: positive brings stock in, negative takes it out.
    "quantity" DECIMAL(18, 4) NOT NULL,
    -- Cost on the way in, selling price on the way out. For Phase 3 valuation.
    "rate" DECIMAL(18, 2) NOT NULL DEFAULT 0,
    -- OPENING | PURCHASE | SALE | DELIVERY | SALES_RETURN | PURCHASE_RETURN
    -- | REVERSAL | ADJUSTMENT | TRANSFER_IN | TRANSFER_OUT. TEXT rather than a
    -- Postgres enum, as `supplyType` is, so a new reason needs no migration.
    "type" TEXT NOT NULL,
    -- INVOICE | PURCHASE_INVOICE | DELIVERY_CHALLAN | CREDIT_NOTE | DEBIT_NOTE
    -- | STOCK_ADJUSTMENT | OPENING_BALANCE. No FK: one column, several tables.
    "sourceType" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "sourceItemId" TEXT,
    "batchNumber" TEXT,
    "serialNumber" TEXT,
    "expiryDate" TIMESTAMP(3),
    -- When the goods moved, which is the document's date.
    "date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "narration" TEXT,
    "createdById" TEXT,
    -- No updatedAt and no deletedAt: this table is append-only by design.
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_movements_pkey" PRIMARY KEY ("id"),
    -- Foreign keys are declared inline rather than as later ALTER TABLE
    -- statements so that re-running this file is a no-op: Postgres has no
    -- `ADD CONSTRAINT IF NOT EXISTS`, and a bare ADD CONSTRAINT after
    -- `CREATE TABLE IF NOT EXISTS` had already skipped would fail.
    CONSTRAINT "stock_movements_tenantId_fkey"
        FOREIGN KEY ("tenantId") REFERENCES "tenants" ("id")
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "stock_movements_productId_fkey"
        FOREIGN KEY ("productId") REFERENCES "products" ("id")
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "stock_movements_warehouseId_fkey"
        FOREIGN KEY ("warehouseId") REFERENCES "warehouses" ("id")
        ON DELETE SET NULL ON UPDATE CASCADE
);

-- One warehouse name per business.
CREATE UNIQUE INDEX IF NOT EXISTS "warehouses_tenantId_name_key"
    ON "warehouses" ("tenantId", "name");

-- On-hand for one product, and the per-tenant stock report.
CREATE INDEX IF NOT EXISTS "stock_movements_tenantId_productId_date_idx"
    ON "stock_movements" ("tenantId", "productId", "date");

-- "What did this document do to stock?", and the idempotency check.
CREATE INDEX IF NOT EXISTS "stock_movements_tenantId_sourceType_sourceId_idx"
    ON "stock_movements" ("tenantId", "sourceType", "sourceId");

CREATE INDEX IF NOT EXISTS "stock_movements_tenantId_warehouseId_productId_idx"
    ON "stock_movements" ("tenantId", "warehouseId", "productId");
