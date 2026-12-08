CREATE TABLE "charge_adjustments" (
  "id" serial PRIMARY KEY NOT NULL,
  "charge_id" integer NOT NULL CONSTRAINT "charge_adjustments_charge_id_rent_charges_id_fk" REFERENCES "public"."rent_charges"("id") ON DELETE restrict,
  "request_key" text NOT NULL,
  "effective_date" date NOT NULL,
  "delta_ils" numeric(14,2) NOT NULL,
  "before_ils" numeric(14,2) NOT NULL,
  "after_ils" numeric(14,2) NOT NULL,
  "reason" text NOT NULL,
  "created_by" integer NOT NULL CONSTRAINT "charge_adjustments_created_by_users_id_fk" REFERENCES "public"."users"("id") ON DELETE restrict,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "charge_adjustments_request_uq" UNIQUE("charge_id","request_key"),
  CONSTRAINT "charge_adjustments_amount_ck" CHECK ("delta_ils" <> 0 AND "before_ils" >= 0 AND "after_ils" >= 0 AND "before_ils" + "delta_ils" = "after_ils")
);
--> statement-breakpoint
CREATE INDEX "charge_adjustments_charge_date_idx" ON "charge_adjustments" ("charge_id","effective_date");
