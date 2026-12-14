-- Phase 3: route a payment to a specific bank account.
--
-- Additive and nullable, so nothing is backfilled and nothing is re-posted.
-- NULL means the generic Bank ledger, which is exactly where every payment
-- made before bank accounts existed was posted -- so their journal entries
-- stay true without being touched.
ALTER TABLE "payments"
  ADD COLUMN IF NOT EXISTS "bankAccountId" TEXT;
ALTER TABLE "purchase_payments"
  ADD COLUMN IF NOT EXISTS "bankAccountId" TEXT;

CREATE INDEX IF NOT EXISTS "payments_bankAccountId_idx"
  ON "payments"("bankAccountId");
CREATE INDEX IF NOT EXISTS "purchase_payments_bankAccountId_idx"
  ON "purchase_payments"("bankAccountId");

DO $$
BEGIN
  ALTER TABLE "payments" ADD CONSTRAINT "payments_bankAccountId_fkey"
    FOREIGN KEY ("bankAccountId") REFERENCES "bank_accounts"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "purchase_payments"
    ADD CONSTRAINT "purchase_payments_bankAccountId_fkey"
    FOREIGN KEY ("bankAccountId") REFERENCES "bank_accounts"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
