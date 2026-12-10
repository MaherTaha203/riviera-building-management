-- REC-INT-01: additive storage only. No inferred links, backfill or monetary writes.
CREATE TABLE "installment_cheque_links" (
  "cheque_id" integer PRIMARY KEY REFERENCES "cheques"("id") ON DELETE restrict,
  "payment_installment_id" integer NOT NULL REFERENCES "contract_payment_installments"("id") ON DELETE restrict,
  "created_by" integer NOT NULL REFERENCES "users"("id") ON DELETE restrict,
  "created_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "installment_cheque_links_installment_idx" ON "installment_cheque_links" ("payment_installment_id");
--> statement-breakpoint
CREATE TABLE "receipt_contract_settlements" (
  "receipt_voucher_id" integer PRIMARY KEY REFERENCES "receipt_vouchers"("id") ON DELETE restrict,
  "contract_id" integer NOT NULL REFERENCES "contracts"("id") ON DELETE restrict,
  "contract_currency" text NOT NULL,
  "effective_date" date NOT NULL,
  "applied_receipt_amount" numeric(14,2) NOT NULL,
  "unallocated_receipt_amount" numeric(14,2) NOT NULL,
  "settled_contract_amount" numeric(14,2) NOT NULL,
  "booked_applied_ils" numeric(14,2) NOT NULL,
  "settlement_ils" numeric(14,2) NOT NULL,
  "unallocated_booked_ils" numeric(14,2) NOT NULL,
  "created_by" integer NOT NULL REFERENCES "users"("id") ON DELETE restrict,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "receipt_contract_settlements_currency_ck" CHECK (length(trim("contract_currency")) > 0),
  CONSTRAINT "receipt_contract_settlements_amounts_ck" CHECK (
    "applied_receipt_amount" >= 0 AND "unallocated_receipt_amount" >= 0 AND
    "settled_contract_amount" >= 0 AND "booked_applied_ils" >= 0 AND
    "settlement_ils" >= 0 AND "unallocated_booked_ils" >= 0 AND
    "applied_receipt_amount" + "unallocated_receipt_amount" > 0 AND
    "booked_applied_ils" + "unallocated_booked_ils" > 0 AND
    (("settled_contract_amount" = 0 AND "settlement_ils" = 0 AND "applied_receipt_amount" = 0 AND "booked_applied_ils" = 0)
     OR ("settled_contract_amount" > 0 AND "settlement_ils" > 0 AND "applied_receipt_amount" > 0))
  )
);
--> statement-breakpoint
CREATE INDEX "receipt_contract_settlements_contract_idx" ON "receipt_contract_settlements" ("contract_id");
