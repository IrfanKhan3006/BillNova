-- Clinic businesses (tenants.businessType = 'CLINIC') bill patients, not buyers.
-- Every column here is nullable and additive: no existing row or query changes.

-- Patient details on the customer record
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "age" INTEGER;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "gender" TEXT;

-- Consultation details on the bill
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "doctorName" TEXT;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "diagnosis" TEXT;
