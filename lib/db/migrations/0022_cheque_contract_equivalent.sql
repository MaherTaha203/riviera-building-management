-- Null means same-currency nominal amount only; never infer a mixed-currency equivalent.
ALTER TABLE installment_cheque_links ADD COLUMN agreed_contract_amount numeric(14,2);
--> statement-breakpoint
ALTER TABLE installment_cheque_links ADD CONSTRAINT installment_cheque_contract_amount_ck CHECK (agreed_contract_amount IS NULL OR agreed_contract_amount > 0);
