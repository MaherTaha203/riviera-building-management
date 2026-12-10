-- Permanent retirement is distinct from cancelling a scheduled retry.
ALTER TABLE cheque_collection_attempts DROP CONSTRAINT cheque_attempt_event_ck;
--> statement-breakpoint
ALTER TABLE cheque_collection_attempts ADD CONSTRAINT cheque_attempt_event_ck CHECK (event_type in ('requested','presented','cleared','bounced','returned','cancelled','retired'));
--> statement-breakpoint
ALTER TABLE cheque_collection_attempts DROP CONSTRAINT cheque_attempt_bank_ck;
--> statement-breakpoint
ALTER TABLE cheque_collection_attempts ADD CONSTRAINT cheque_attempt_bank_ck CHECK (event_type in ('requested','cancelled','retired') OR bank_account_id IS NOT NULL);
--> statement-breakpoint
ALTER TABLE installment_cheque_links ADD COLUMN replaces_cheque_id integer;
--> statement-breakpoint
ALTER TABLE installment_cheque_links ADD CONSTRAINT installment_cheque_replaces_fk FOREIGN KEY(replaces_cheque_id) REFERENCES cheques(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE installment_cheque_links ADD CONSTRAINT installment_cheque_replaces_uq UNIQUE(replaces_cheque_id);
--> statement-breakpoint
ALTER TABLE installment_cheque_links ADD CONSTRAINT installment_cheque_replaces_ck CHECK (replaces_cheque_id IS NULL OR replaces_cheque_id <> cheque_id);
