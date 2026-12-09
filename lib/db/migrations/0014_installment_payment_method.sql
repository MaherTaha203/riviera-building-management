-- Optional agreed instrument, not a voucher or a cash movement. Existing rows stay unspecified.
ALTER TABLE "contract_payment_installments" ADD COLUMN "payment_method" text;
--> statement-breakpoint
ALTER TABLE "contract_payment_installments" ADD CONSTRAINT "contract_payment_installments_method_ck" CHECK ("payment_method" in ('cash','cheque','bank_transfer','other'));
