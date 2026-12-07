-- Additive, no changes to legacy contract or charge rows.
CREATE TABLE "contract_payment_plans" (
  "id" serial PRIMARY KEY NOT NULL,
  "contract_id" integer NOT NULL CONSTRAINT "contract_payment_plans_contract_id_contracts_id_fk" REFERENCES "public"."contracts"("id") ON DELETE restrict,
  "revision" integer NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "currency" text NOT NULL,
  "exchange_rate" numeric(10,4) NOT NULL,
  "total" numeric(14,2) NOT NULL,
  "total_ils" numeric(14,2) NOT NULL,
  "created_by" integer NOT NULL CONSTRAINT "contract_payment_plans_created_by_users_id_fk" REFERENCES "public"."users"("id") ON DELETE restrict,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "contract_payment_plans_revision_uq" UNIQUE("contract_id","revision"),
  CONSTRAINT "contract_payment_plans_revision_ck" CHECK ("revision" > 0),
  CONSTRAINT "contract_payment_plans_status_ck" CHECK ("status" in ('draft','approved','superseded')),
  CONSTRAINT "contract_payment_plans_amount_ck" CHECK ("total" > 0 and "total_ils" > 0 and "exchange_rate" > 0)
);
--> statement-breakpoint
CREATE TABLE "contract_payment_installments" (
  "id" serial PRIMARY KEY NOT NULL,
  "plan_id" integer NOT NULL CONSTRAINT "contract_payment_installments_plan_id_contract_payment_plans_id_fk" REFERENCES "public"."contract_payment_plans"("id") ON DELETE restrict,
  "position" integer NOT NULL,
  "due_date" date NOT NULL,
  "amount" numeric(14,2) NOT NULL,
  CONSTRAINT "contract_payment_installments_position_uq" UNIQUE("plan_id","position"),
  CONSTRAINT "contract_payment_installments_position_ck" CHECK ("position" > 0),
  CONSTRAINT "contract_payment_installments_amount_ck" CHECK ("amount" > 0)
);
--> statement-breakpoint
CREATE INDEX "contract_payment_installments_due_date_idx" ON "contract_payment_installments" USING btree ("due_date");
