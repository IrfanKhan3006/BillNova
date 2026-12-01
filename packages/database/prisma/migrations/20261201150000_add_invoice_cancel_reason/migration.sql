-- Cancelling a bill (status VOID) now records why, so anyone looking at the
-- bill later sees the reason instead of an unexplained VOID.
-- Both columns are nullable and additive.

ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "cancelReason" TEXT;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "cancelledAt" TIMESTAMP(3);
