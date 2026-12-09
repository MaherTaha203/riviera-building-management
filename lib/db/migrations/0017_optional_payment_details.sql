-- Optional contractual note/split. Existing rows and all financial movements remain unchanged.
ALTER TABLE "contract_payment_installments" ADD COLUMN "payment_details" jsonb;
