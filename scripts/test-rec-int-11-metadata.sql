-- Run in the same session as rec-int-11-metadata.sql. Synthetic only.
DO $test$
DECLARE
  f integer := -170011001;
  marker text := 'REC-INT-11-SYNTHETIC';
  receipts jsonb; instruments jsonb; result jsonb; rejected boolean;
BEGIN
 BEGIN
  INSERT INTO tenants(id,name,phone) VALUES(f,marker,'000');
  INSERT INTO units(id,unit_number,floor,area) VALUES(f,marker,'1',1);
  INSERT INTO contracts(id,contract_number,tenant_id,unit_id,start_date,end_date,rent_amount,rent_amount_ils,currency,exchange_rate,status)
   VALUES(f,marker,f,f,'2026-01-01','2026-12-31',200,720,'USD',3.6,'active');
  INSERT INTO receipt_vouchers(id,voucher_number,date,payer_name,tenant_id,amount,currency,exchange_rate,amount_ils,payment_method)
   VALUES(f,marker,'2026-06-01',marker,f,100,'USD',3.7,370,'cash');
  INSERT INTO cheques(id,cheque_number,type,amount,currency,exchange_rate,amount_ils,bank_name,cheque_date,due_date,drawer_name,tenant_id,status)
   VALUES(f,marker,'incoming',50,'USD',3.7,185,marker,'2026-05-01','2026-06-01',marker,f,'pending');
  receipts:=jsonb_build_array(jsonb_build_object('id',f,'tenant_id',f,'contract_id',f,'currency','USD','amount',100,'booked',370,'receipt_date','2026-06-01'));
  instruments:=jsonb_build_array(jsonb_build_object('id',f,'tenant_id',f,'currency','USD','amount',50,'old_number',marker,'new_number',marker||'-corrected','old_due','2026-06-01','new_due','2026-06-02'));
  -- A stale instrument at the end of a batch must not leave a receipt linked.
  rejected:=false;
  BEGIN
   PERFORM pg_temp.rec_int_11_metadata(receipts,jsonb_set(instruments,'{0,old_number}','"stale"'));
  EXCEPTION WHEN raise_exception THEN rejected:=true; END;
  IF NOT rejected OR (SELECT contract_id FROM receipt_vouchers WHERE id=f) IS NOT NULL THEN RAISE EXCEPTION 'Stale instrument did not roll back batch'; END IF;
  result:=pg_temp.rec_int_11_metadata(receipts,instruments);
  IF (result->>'receipts_changed')::int<>1 OR (result->>'cheques_changed')::int<>1
     OR (SELECT contract_id FROM receipt_vouchers WHERE id=f)<>f
     OR (SELECT due_date FROM cheques WHERE id=f)<>DATE '2026-06-02' THEN RAISE EXCEPTION 'Metadata result incorrect: %',result; END IF;
  result:=pg_temp.rec_int_11_metadata(receipts,instruments);
  IF (result->>'receipts_changed')::int<>0 OR (result->>'cheques_changed')::int<>0 THEN RAISE EXCEPTION 'Repeat not idempotent'; END IF;
  IF (SELECT count(*) FROM audit_log WHERE entity_id=f AND user_id=0 AND user_name='REC-INT-11 authorized maintenance')<>2 THEN RAISE EXCEPTION 'Audit evidence missing or repeated'; END IF;
  rejected:=false;
  BEGIN
   PERFORM pg_temp.rec_int_11_metadata(jsonb_set(receipts,'{0,amount}','999'), '[]'::jsonb);
  EXCEPTION WHEN raise_exception THEN rejected:=true; END;
  IF NOT rejected THEN RAISE EXCEPTION 'Stale receipt accepted'; END IF;
  RAISE EXCEPTION USING ERRCODE='ZX011',MESSAGE='rollback synthetic fixture';
 EXCEPTION WHEN SQLSTATE 'ZX011' THEN NULL; END;
 IF EXISTS (SELECT 1 FROM receipt_vouchers WHERE id=f) OR EXISTS (SELECT 1 FROM cheques WHERE id=f) OR EXISTS(SELECT 1 FROM audit_log WHERE entity_id=f) THEN RAISE EXCEPTION 'Fixture leaked'; END IF;
 RAISE NOTICE 'REC-INT-11 metadata, atomic stale refusal, idempotence and maintenance audit passed';
END $test$;
