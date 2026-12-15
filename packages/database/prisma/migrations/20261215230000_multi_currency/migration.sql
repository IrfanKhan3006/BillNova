-- Foreign-currency documents and the exchange difference on settling them.
--
-- EVERY EXISTING MONEY COLUMN KEEPS MEANING RUPEES. These columns are added
-- beside them, never in place of them. The defaults -- 'INR' and a rate of 1 --
-- make every row already in these tables correct without being touched, and
-- make every domestic document written from now on correct without the caller
-- knowing this feature exists.
--
-- Why not store amounts in the document currency: sixteen live tenants, every
-- report, the Trial Balance and three GST returns read these columns as
-- rupees. A column that sometimes held dollars would make all of them sum
-- dollars into rupee totals and none of them would crash. A wrong figure that
-- ties is worse than a failure.

ALTER TABLE "invoices"
  ADD COLUMN IF NOT EXISTS "currency"     TEXT NOT NULL DEFAULT 'INR',
  ADD COLUMN IF NOT EXISTS "exchangeRate" DECIMAL(18,6) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "rateSource"   TEXT,
  ADD COLUMN IF NOT EXISTS "foreignTotal" DECIMAL(18,2);

ALTER TABLE "purchase_invoices"
  ADD COLUMN IF NOT EXISTS "currency"     TEXT NOT NULL DEFAULT 'INR',
  ADD COLUMN IF NOT EXISTS "exchangeRate" DECIMAL(18,6) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "rateSource"   TEXT,
  ADD COLUMN IF NOT EXISTS "foreignTotal" DECIMAL(18,2);

-- The settlement side. `exchangeDiff` is the realised difference that was
-- actually posted, kept so an audit can see the figure after the rates in use
-- have moved on, and so a re-post cannot quietly produce a different one.
ALTER TABLE "payments"
  ADD COLUMN IF NOT EXISTS "currency"      TEXT NOT NULL DEFAULT 'INR',
  ADD COLUMN IF NOT EXISTS "exchangeRate"  DECIMAL(18,6) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "rateSource"    TEXT,
  ADD COLUMN IF NOT EXISTS "foreignAmount" DECIMAL(18,2),
  ADD COLUMN IF NOT EXISTS "exchangeDiff"  DECIMAL(18,2);

ALTER TABLE "purchase_payments"
  ADD COLUMN IF NOT EXISTS "currency"      TEXT NOT NULL DEFAULT 'INR',
  ADD COLUMN IF NOT EXISTS "exchangeRate"  DECIMAL(18,6) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "rateSource"    TEXT,
  ADD COLUMN IF NOT EXISTS "foreignAmount" DECIMAL(18,2),
  ADD COLUMN IF NOT EXISTS "exchangeDiff"  DECIMAL(18,2);
