-- REC-INT: append-only retry history. No inferred events, no money writes.
CREATE TABLE "cheque_collection_attempts" (
  "id" serial PRIMARY KEY NOT NULL,
  "cheque_id" integer NOT NULL,
  "attempt_number" integer NOT NULL,
  "event_type" text NOT NULL,
  "event_date" date NOT NULL,
  "original_due_date" date NOT NULL,
  "request_key" text NOT NULL,
  "reason" text NOT NULL,
  "bank_account_id" integer,
  "created_by" integer NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "cheque_attempt_cheque_id_fk" FOREIGN KEY ("cheque_id") REFERENCES "cheques"("id") ON DELETE restrict,
  CONSTRAINT "cheque_attempt_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id") ON DELETE restrict,
  CONSTRAINT "cheque_attempt_created_by_fk" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE restrict,
  CONSTRAINT "cheque_attempt_event_uq" UNIQUE ("cheque_id", "attempt_number", "event_type"),
  CONSTRAINT "cheque_attempt_request_uq" UNIQUE ("cheque_id", "request_key"),
  CONSTRAINT "cheque_attempt_number_ck" CHECK ("attempt_number" > 0),
  CONSTRAINT "cheque_attempt_event_ck" CHECK ("event_type" in ('requested', 'presented', 'cleared', 'bounced', 'returned', 'cancelled')),
  CONSTRAINT "cheque_attempt_reason_ck" CHECK (length(trim("reason")) > 0),
  CONSTRAINT "cheque_attempt_request_key_ck" CHECK (length(trim("request_key")) > 0),
  CONSTRAINT "cheque_attempt_bank_ck" CHECK ("event_type" = 'requested' OR "event_type" = 'cancelled' OR "bank_account_id" IS NOT NULL)
);
