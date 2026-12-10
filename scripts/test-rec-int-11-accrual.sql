-- Synthetic data, not the production manifest. Same session as helper.
DO $qa$
DECLARE f integer:=-170011101; other_id integer:=-170011102; label text:='REC-INT-11-ACCRUAL-SYNTHETIC';
 ar integer; inc integer; j text; result jsonb; rejected boolean:=false;
BEGIN
 BEGIN
  INSERT INTO accounts(id,code,name,type,is_system) VALUES(-170011103,'1100','Synthetic receivable','asset',true) ON CONFLICT(code) DO NOTHING;
  INSERT INTO accounts(id,code,name,type,is_system) VALUES(-170011104,'4000','Synthetic rent income','income',true) ON CONFLICT(code) DO NOTHING;
  SELECT id INTO ar FROM accounts WHERE code='1100';
  SELECT id INTO inc FROM accounts WHERE code='4000';
  IF ar IS NULL OR inc IS NULL THEN RAISE EXCEPTION 'System chart required'; END IF;
  INSERT INTO tenants(id,name,phone) VALUES(f,label,'000');
  INSERT INTO units(id,unit_number,floor,area) VALUES(f,label,'1',1);
  INSERT INTO contracts(id,contract_number,tenant_id,unit_id,start_date,end_date,rent_amount,rent_amount_ils,currency,exchange_rate,status,rent_basis)
  VALUES(f,label,f,f,'2026-01-01','2026-12-31',200,200,'ILS',1,'active','annual');
  INSERT INTO rent_charges(id,contract_id,tenant_id,period_start,period_end,due_date,amount_ils,allocated_ils,status,kind)
  VALUES(f,f,f,'2026-01-01','2026-06-30','2026-01-01',125,60,'open','rent'),
        (other_id,f,f,'2026-07-01','2026-12-31','2026-07-01',100,0,'open','rent');
  INSERT INTO receipt_vouchers(id,voucher_number,date,payer_name,tenant_id,contract_id,amount,currency,exchange_rate,amount_ils,payment_method)
  VALUES(f,label,'2026-01-01',label,f,f,60,'ILS',1,60,'cash');
  INSERT INTO receipt_allocations(receipt_voucher_id,rent_charge_id,amount_ils) VALUES(f,f,60);
  j:=gen_random_uuid()::text;
  INSERT INTO financial_movements(source_type,source_id,account_id,txn_date,amount_ils,direction,related_party_type,related_party_id,status,entry_id)
  VALUES('rent_charge',f,ar,'2026-01-01',125,'credit','tenant',f,'posted',j),
        ('rent_charge',f,inc,'2026-01-01',125,'debit','tenant',f,'posted',j);
  BEGIN
   PERFORM pg_temp.rec_int_11_accrual_correction(f,f,f,125,99,60,'2026-01-01',200,'synthetic-stale-total','QA reject wrong total');
  EXCEPTION WHEN raise_exception THEN rejected:=true; END;
  IF NOT rejected OR (SELECT amount_ils FROM rent_charges WHERE id=f)<>125 THEN RAISE EXCEPTION 'Wrong total not rejected atomically'; END IF;
  result:=pg_temp.rec_int_11_accrual_correction(f,f,f,125,100,60,'2026-01-01',200,'synthetic-accrual-correction','QA correct old accrual');
  IF (result->>'receivable_change')::numeric<>-25 OR (result->>'remaining')::numeric<>40 OR (SELECT count(*) FROM financial_movements WHERE source_type='rent_charge' AND source_id=f)<>6 THEN RAISE EXCEPTION 'Correction result mismatch: %',result; END IF;
  result:=pg_temp.rec_int_11_accrual_correction(f,f,f,125,100,60,'2026-01-01',200,'synthetic-accrual-correction','QA correct old accrual');
  IF (result->>'already_corrected')::boolean IS DISTINCT FROM true OR (SELECT count(*) FROM financial_movements WHERE source_type='rent_charge' AND source_id=f)<>6 THEN RAISE EXCEPTION 'Repeated correction changed journal'; END IF;
  IF EXISTS(SELECT 1 FROM charge_adjustments WHERE charge_id=f) OR (SELECT count(*) FROM audit_log WHERE entity_id=f AND user_id=0 AND entity_type='rent_charge')<>1 THEN RAISE EXCEPTION 'Correction misclassified or audit missing'; END IF;
  RAISE EXCEPTION USING ERRCODE='ZX012',MESSAGE='rollback synthetic correction';
 EXCEPTION WHEN SQLSTATE 'ZX012' THEN NULL; END;
 IF EXISTS(SELECT 1 FROM rent_charges WHERE id=f) OR EXISTS(SELECT 1 FROM financial_movements WHERE source_type='rent_charge' AND source_id=f) THEN RAISE EXCEPTION 'Fixture leaked'; END IF;
 RAISE NOTICE 'REC-INT-11 accrual correction, exact balance, stale refusal and idempotence passed';
END $qa$;
