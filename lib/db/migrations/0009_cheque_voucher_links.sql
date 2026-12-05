ALTER TABLE "cheques" ADD COLUMN "receipt_voucher_id" integer;--> statement-breakpoint
ALTER TABLE "cheques" ADD COLUMN "payment_voucher_id" integer;--> statement-breakpoint
ALTER TABLE "cheques" ADD CONSTRAINT "cheques_receipt_voucher_id_receipt_vouchers_id_fk" FOREIGN KEY ("receipt_voucher_id") REFERENCES "public"."receipt_vouchers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cheques" ADD CONSTRAINT "cheques_payment_voucher_id_payment_vouchers_id_fk" FOREIGN KEY ("payment_voucher_id") REFERENCES "public"."payment_vouchers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cheques" ADD CONSTRAINT "cheques_receipt_voucher_id_uq" UNIQUE("receipt_voucher_id");--> statement-breakpoint
ALTER TABLE "cheques" ADD CONSTRAINT "cheques_payment_voucher_id_uq" UNIQUE("payment_voucher_id");--> statement-breakpoint
ALTER TABLE "cheques" ADD CONSTRAINT "cheques_single_source_voucher_ck" CHECK (not ("cheques"."receipt_voucher_id" is not null and "cheques"."payment_voucher_id" is not null));