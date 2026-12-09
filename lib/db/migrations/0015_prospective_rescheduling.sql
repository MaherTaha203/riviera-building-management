-- Carry references are verified under the tenant transaction lock. No existing charge is rewritten.
ALTER TABLE "contract_payment_installments" ADD COLUMN "carried_charge_id" integer;
--> statement-breakpoint
ALTER TABLE "contract_payment_installments" ADD CONSTRAINT "contract_payment_installments_carry_uq" UNIQUE("plan_id","carried_charge_id");
--> statement-breakpoint
ALTER TABLE "contract_payment_installments" ADD CONSTRAINT "contract_payment_installments_carry_ck" CHECK ("carried_charge_id" > 0);
--> statement-breakpoint
ALTER TABLE "contract_payment_plans" ADD COLUMN "revision_reason" text;
--> statement-breakpoint
ALTER TABLE "contract_payment_plans" ADD COLUMN "effective_date" date;

--> statement-breakpoint
ALTER TABLE "contract_payment_installments" ADD CONSTRAINT "contract_payment_installments_carried_charge_id_rent_charges_id_fk" FOREIGN KEY ("carried_charge_id") REFERENCES "public"."rent_charges"("id") ON DELETE restrict;
