-- Stable original installment identity before or after issuance.
ALTER TABLE contract_payment_installments ADD COLUMN carried_installment_id integer;
--> statement-breakpoint
ALTER TABLE contract_payment_installments ADD CONSTRAINT contract_installment_original_fk FOREIGN KEY(carried_installment_id) REFERENCES contract_payment_installments(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE contract_payment_installments ADD CONSTRAINT contract_payment_installments_identity_uq UNIQUE(plan_id,carried_installment_id);
--> statement-breakpoint
ALTER TABLE contract_payment_installments ADD CONSTRAINT contract_payment_installments_identity_ck CHECK (carried_installment_id IS NULL OR carried_installment_id <> id);
