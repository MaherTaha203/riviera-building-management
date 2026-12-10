-- Actual ILS received is explicit; the cheque and its receipt retain original booking.
ALTER TABLE cheque_collection_attempts ADD COLUMN actual_booked_ils numeric(14,2);
--> statement-breakpoint
ALTER TABLE cheque_collection_attempts ADD CONSTRAINT cheque_attempt_actual_booked_ck CHECK ((("event_type" = 'cleared' AND "actual_booked_ils" IS NOT NULL AND "actual_booked_ils" > 0) OR ("event_type" <> 'cleared' AND "actual_booked_ils" IS NULL)));
