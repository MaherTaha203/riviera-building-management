-- Approved economic addenda preserve the exact recognition periods.
ALTER TABLE "contract_payment_plans" ADD COLUMN "recognition_snapshot" jsonb;
