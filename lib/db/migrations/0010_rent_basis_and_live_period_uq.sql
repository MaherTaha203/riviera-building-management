ALTER TABLE "rent_charges" DROP CONSTRAINT "rent_charges_contract_period_kind_uq";--> statement-breakpoint
ALTER TABLE "contracts" ADD COLUMN "rent_basis" text DEFAULT 'per_period' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "rent_charges_contract_period_kind_uq" ON "rent_charges" USING btree ("contract_id","period_start","kind") WHERE "rent_charges"."status" <> 'cancelled';--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_rent_basis_ck" CHECK ("contracts"."rent_basis" in ('per_period', 'annual'));