-- Synthetic historical rebase: old charge pattern, actual cash and cleared
-- instrument, one pending instrument. All rows rolled back. No customer data.
DO $qa$
DECLARE f integer:=-170011201; g integer:=-170011202; h integer:=-170011203;
 actor integer:=170011204; ar integer; inc integer; cash integer; bank integer; bank_legacy integer;
 label text:='REC-INT11-REBASE-QA'; j text; result jsonb; manifest jsonb; refused boolean:=false;
BEGIN
 BEGIN
  INSERT INTO accounts(id,code,name,type,is_system,kind) VALUES
   (-170011210,'1100','QA receivable','asset',true,NULL),(-170011211,'4000','QA rent','income',true,NULL),
   (-170011212,'1000','QA cash','asset',true,'cash'),(-170011213,'4200','QA FX gain','income',true,NULL),(-170011214,'5200','QA FX loss','expense',true,NULL) ON CONFLICT(code) DO NOTHING;
  SELECT id INTO ar FROM accounts WHERE code='1100';
  SELECT id INTO inc FROM accounts WHERE code='4000';
  SELECT id INTO cash FROM accounts WHERE code='1000';
  INSERT INTO users(id,username,name,password_hash,role) VALUES(actor,label,label,'fixture-no-login','manager');
  INSERT INTO bank_accounts(id,bank_name,account_number,account_name,balance_ils,currency) VALUES(f,label,label,label,185,'ILS');
  INSERT INTO accounts(id,name,type,kind,legacy_bank_account_id) VALUES(-170011215,label,'asset','bank',f) RETURNING id INTO bank;
  INSERT INTO tenants(id,name,phone,balance) VALUES(f,label,'000',555);
  INSERT INTO units(id,unit_number,floor,area) VALUES(f,label,'1',1);
  INSERT INTO contracts(id,contract_number,tenant_id,unit_id,start_date,end_date,rent_amount,rent_amount_ils,currency,exchange_rate,status,rent_basis)
   VALUES(f,label,f,f,'2026-01-01','2026-12-31',200,720,'USD',3.6,'active','annual');
  INSERT INTO rent_charges(id,contract_id,tenant_id,period_start,period_end,due_date,amount_ils,allocated_ils,status,kind)
   VALUES(f,f,f,'2026-01-01','2026-06-30','2026-01-01',360,360,'settled','rent'),(g,f,f,'2026-07-01','2026-12-31','2026-07-01',360,195,'open','rent');
  INSERT INTO receipt_vouchers(id,voucher_number,date,payer_name,tenant_id,contract_id,amount,currency,exchange_rate,amount_ils,payment_method,cheque_number,bank_name,cheque_date,due_date)
   VALUES(f,label||'-cash','2026-01-01',label,f,f,100,'USD',3.7,370,'cash',NULL,NULL,NULL,NULL),
         (g,label||'-cleared','2026-06-02',label,f,f,50,'USD',3.7,185,'cheque',label||'-A',label,'2026-01-01','2026-06-01');
  INSERT INTO cheques(id,cheque_number,type,amount,currency,exchange_rate,amount_ils,bank_name,cheque_date,due_date,drawer_name,tenant_id,status,bank_account_id,receipt_voucher_id)
   VALUES(f,label||'-A','incoming',50,'USD',3.7,185,label,'2026-01-01','2026-06-01',label,f,'cleared',f,g),
         (g,label||'-B','incoming',50,'USD',3.7,185,label,'2026-01-01','2026-12-15',label,f,'pending',NULL,NULL);
  INSERT INTO receipt_allocations(receipt_voucher_id,rent_charge_id,amount_ils) VALUES(f,f,360),(f,g,10),(g,g,185);
  j:=gen_random_uuid()::text;
  INSERT INTO financial_movements(source_type,source_id,account_id,txn_date,amount_ils,direction,related_party_type,related_party_id,status,entry_id)
   VALUES('rent_charge',f,ar,'2026-01-01',360,'credit','tenant',f,'posted',j),('rent_charge',f,inc,'2026-01-01',360,'debit','tenant',f,'posted',j);
  j:=gen_random_uuid()::text;
  INSERT INTO financial_movements(source_type,source_id,account_id,txn_date,amount_ils,direction,related_party_type,related_party_id,status,entry_id)
   VALUES('rent_charge',g,ar,'2026-07-01',360,'credit','tenant',f,'posted',j),('rent_charge',g,inc,'2026-07-01',360,'debit','tenant',f,'posted',j);
  j:=gen_random_uuid()::text;
  INSERT INTO financial_movements(source_type,source_id,account_id,txn_date,amount_ils,direction,related_party_type,related_party_id,status,entry_id)
   VALUES('receipt',f,cash,'2026-01-01',370,'credit','tenant',f,'posted',j),('receipt',f,ar,'2026-01-01',370,'debit','tenant',f,'posted',j);
  j:=gen_random_uuid()::text;
  INSERT INTO financial_movements(source_type,source_id,account_id,txn_date,amount_ils,direction,related_party_type,related_party_id,status,entry_id)
   VALUES('cheque',f,bank,'2026-06-01',185,'credit','tenant',f,'posted',j),('cheque',f,ar,'2026-06-01',185,'debit','tenant',f,'posted',j);
  manifest:=jsonb_build_object('contract_id',f,'total',200,'total_ils',720,'currency','USD','expected_revision',0,'rows',jsonb_build_array(
   jsonb_build_object('due','2026-01-01','amount',50,'receipt_id',f),
   jsonb_build_object('due','2026-03-01','amount',50,'receipt_id',f),
   jsonb_build_object('due','2026-06-01','amount',50,'cheque_id',f,'cheque_number',label||'-A','cheque_due','2026-06-01','expected_status','cleared'),
   jsonb_build_object('due','2026-12-01','amount',50,'cheque_id',g,'cheque_number',label||'-B','cheque_due','2026-12-15','expected_status','pending')));
  BEGIN
   PERFORM pg_temp.rec_int11_rebase(jsonb_set(manifest,'{rows,3,cheque_number}','"wrong"'),actor);
  EXCEPTION WHEN raise_exception THEN refused:=true; END;
  IF NOT refused OR EXISTS(SELECT 1 FROM contract_payment_plans WHERE contract_id=f) THEN RAISE EXCEPTION 'Stale instrument accepted'; END IF;
  result:=pg_temp.rec_int11_rebase(manifest,actor);
  IF (result->>'paid_rows')::int<>3 OR (result->>'remaining_ils')::numeric<>180 OR (result->>'fx_ils')::numeric<>15
    OR (SELECT balance FROM tenants WHERE id=f)<>540 OR (SELECT count(*) FROM receipt_contract_settlements WHERE contract_id=f)<>2
    OR (SELECT count(*) FROM installment_cheque_links WHERE cheque_id IN(f,g))<>2 OR (SELECT count(*) FROM rent_charges WHERE contract_id=f AND status='cancelled')<>2
    OR (SELECT count(*) FROM rent_charges WHERE contract_id=f AND status='settled')<>3 OR (SELECT count(*) FROM rent_charges WHERE contract_id=f AND status='open')<>1
    OR (SELECT count(*) FROM financial_movements WHERE source_type='cheque' AND source_id=g)<>0 THEN RAISE EXCEPTION 'Unexpected rebase result: %',result; END IF;
  refused:=false;
  BEGIN PERFORM pg_temp.rec_int11_rebase(manifest,actor); EXCEPTION WHEN raise_exception THEN refused:=true; END;
  IF NOT refused THEN RAISE EXCEPTION 'Stale replay accepted'; END IF;
  RAISE EXCEPTION USING ERRCODE='ZX011',MESSAGE=result::text;
 EXCEPTION WHEN SQLSTATE 'ZX011' THEN GET STACKED DIAGNOSTICS label=MESSAGE_TEXT; PERFORM set_config('recint11.synthetic',label,true); END;
 IF EXISTS(SELECT 1 FROM contracts WHERE id=f) THEN RAISE EXCEPTION 'Fixture leaked'; END IF;
 RAISE NOTICE 'REC-INT-11 synthetic historical schedule rebase passed';
END $qa$;
