-- Explicit historical rebase. Session-local; never called by migration or app boot.
-- Manifest: contract_id, total, total_ils, currency, expected_revision,
-- rows [{due,amount,receipt_id?,cheque_id?}]. All amounts exact decimals.
-- This helper deliberately refuses already scoped, adjusted or partially
-- accrued contracts; no guessed links, no edited original money postings.
CREATE OR REPLACE FUNCTION pg_temp.rec_int11_rebase(p jsonb,p_actor integer)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE c contracts%ROWTYPE; v receipt_vouchers%ROWTYPE; ch cheques%ROWTYPE;
 q rent_charges%ROWTYPE; m financial_movements%ROWTYPE; x record; y record;
 ar integer; income integer; fxaccount integer; cash_id integer; money_id integer;
 pid integer; iid integer; cid integer; vid integer; rev integer; n integer;
 agreement_total numeric; agreement_ils numeric; installment_ils numeric; booked numeric; delta numeric;
 nominal_used numeric; booked_used numeric; fx_total numeric:=0; received numeric:=0;
 recognition jsonb; old_alloc jsonb; old_charges jsonb; key text; journal text;
 money_hash text; receipts_hash text; revenue_after jsonb; bank_count integer;
 pending_count integer:=0; cleared_count integer:=0; paid_count integer:=0;
 register_date date:=CURRENT_DATE; seq bigint; vn text; src text; sid integer;
 settlement_date date; first_date date; last_date date; other_count integer;
BEGIN
 IF jsonb_typeof(p->'rows') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'rows')<1 OR jsonb_array_length(p->'rows')>600 THEN RAISE EXCEPTION 'Invalid schedule'; END IF;
 LOCK TABLE contracts,tenants,users,contract_payment_plans,contract_payment_installments,
   rent_charges,receipt_allocations,receipt_vouchers,cheques,financial_movements,
   financial_periods,accounts,bank_accounts,charge_adjustments,installment_cheque_links,
   receipt_contract_settlements,cheque_collection_attempts,audit_log IN SHARE ROW EXCLUSIVE MODE NOWAIT;
 IF NOT EXISTS(SELECT 1 FROM users u WHERE u.id=p_actor AND ((u.id>0 AND u.role IN ('admin','manager')) OR (u.id=0 AND u.role='system' AND u.username='__rec_int_maintenance__'))) THEN RAISE EXCEPTION 'Explicit maintenance or approving identity required'; END IF;
 SELECT * INTO c FROM contracts WHERE id=(p->>'contract_id')::int;
 IF NOT FOUND OR c.status<>'active' OR c.currency IS DISTINCT FROM p->>'currency' THEN RAISE EXCEPTION 'Contract identity changed'; END IF;
 agreement_total:=(p->>'total')::numeric; agreement_ils:=(p->>'total_ils')::numeric;
 SELECT coalesce(max(revision),0) INTO rev FROM contract_payment_plans WHERE contract_id=c.id;
 IF rev<>(p->>'expected_revision')::int THEN RAISE EXCEPTION 'Stale plan revision'; END IF;
 IF (c.rent_basis='annual' AND (c.rent_amount<>agreement_total OR c.rent_amount_ils<>agreement_ils))
 OR (c.rent_basis<>'annual' AND (agreement_total/c.rent_amount<>trunc(agreement_total/c.rent_amount) OR round(agreement_total/c.rent_amount*c.rent_amount_ils,2)<>agreement_ils))
 OR EXISTS(SELECT 1 FROM contract_payment_plans a WHERE a.contract_id=c.id AND a.status='approved' AND (a.total<>agreement_total OR a.total_ils<>agreement_ils OR a.currency<>c.currency))
 THEN RAISE EXCEPTION 'Contract agreement changed'; END IF;
 IF agreement_total<=0 OR agreement_ils<=0 OR (SELECT sum((j->>'amount')::numeric) FROM jsonb_array_elements(p->'rows') j)<>agreement_total OR
    EXISTS(SELECT 1 FROM jsonb_array_elements(p->'rows') j WHERE (j->>'amount')::numeric<=0 OR (j->>'due')::date NOT BETWEEN c.start_date AND c.end_date OR ((j->>'amount')::numeric*100)<>trunc((j->>'amount')::numeric*100) OR (j->>'receipt_id' IS NOT NULL AND j->>'cheque_id' IS NOT NULL))
 THEN RAISE EXCEPTION 'Schedule is outside agreement'; END IF;
 IF EXISTS(SELECT 1 FROM (SELECT (j->>'due')::date due,lag((j->>'due')::date) over(order by ord) prev FROM jsonb_array_elements(p->'rows') WITH ORDINALITY z(j,ord)) t WHERE due<prev) THEN RAISE EXCEPTION 'Rows not chronological'; END IF;
 IF EXISTS(SELECT 1 FROM receipt_contract_settlements WHERE contract_id=c.id) OR EXISTS(SELECT 1 FROM installment_cheque_links l JOIN contract_payment_installments i ON i.id=l.payment_installment_id JOIN contract_payment_plans a ON a.id=i.plan_id WHERE a.contract_id=c.id) OR EXISTS(SELECT 1 FROM charge_adjustments a JOIN rent_charges z ON z.id=a.charge_id WHERE z.contract_id=c.id) OR EXISTS(SELECT 1 FROM rent_charges z WHERE z.contract_id=c.id AND z.status<>'cancelled' AND (z.kind<>'rent' OR z.tenant_id<>c.tenant_id))
 THEN RAISE EXCEPTION 'Existing protected history or adjustments require dedicated review'; END IF;
 IF (SELECT coalesce(sum(z.amount_ils),0) FROM rent_charges z WHERE z.contract_id=c.id AND z.status<>'cancelled')<>agreement_ils THEN RAISE EXCEPTION 'Existing full accrual does not match contract'; END IF;
 IF EXISTS(SELECT 1 FROM financial_periods WHERE status='closed') THEN RAISE EXCEPTION 'Closed periods require separate review'; END IF;
 SELECT id INTO ar FROM accounts WHERE code='1100'; SELECT id INTO income FROM accounts WHERE code='4000'; SELECT id INTO cash_id FROM accounts WHERE code='1000';
 IF ar IS NULL OR income IS NULL OR cash_id IS NULL THEN RAISE EXCEPTION 'Missing chart'; END IF;
 -- Preserve actual recognition dates, not collection dates. All active
 -- accrual legs must be exact balanced pairs, with no non-rent accounts.
 IF EXISTS(SELECT 1 FROM financial_movements f JOIN rent_charges z ON z.id=f.source_id WHERE f.source_type='rent_charge' AND z.contract_id=c.id AND z.status<>'cancelled' AND (f.status<>'posted' OR f.account_id NOT IN(ar,income) OR f.related_party_type IS DISTINCT FROM 'tenant' OR f.related_party_id IS DISTINCT FROM c.tenant_id OR f.entry_id IS NULL)) THEN RAISE EXCEPTION 'Unexpected accrual ledger'; END IF;
 IF EXISTS(SELECT 1 FROM rent_charges z WHERE z.contract_id=c.id AND z.status<>'cancelled' AND (z.amount_ils<>(SELECT coalesce(sum(CASE WHEN f.direction='credit' THEN f.amount_ils ELSE -f.amount_ils END),0) FROM financial_movements f WHERE f.source_type='rent_charge' AND f.source_id=z.id AND f.account_id=ar) OR z.allocated_ils<>(SELECT coalesce(sum(a.amount_ils),0) FROM receipt_allocations a WHERE a.rent_charge_id=z.id))) THEN RAISE EXCEPTION 'Charge and ledger mismatch'; END IF;
 SELECT jsonb_agg(jsonb_build_object('periodStart',dt,'periodEnd',coalesce(next_dt-1,c.end_date),'amountILSCents',(amt*100)::bigint) ORDER BY dt) INTO recognition FROM (
 SELECT dt,amt,lead(dt) OVER(ORDER BY dt) next_dt FROM (
 SELECT f.txn_date dt,sum(CASE WHEN f.direction='debit' THEN f.amount_ils ELSE -f.amount_ils END) amt
 FROM financial_movements f JOIN rent_charges z ON z.id=f.source_id
 WHERE f.source_type='rent_charge' AND z.contract_id=c.id AND z.status<>'cancelled' AND f.account_id=income
 GROUP BY f.txn_date HAVING sum(CASE WHEN f.direction='debit' THEN f.amount_ils ELSE -f.amount_ils END)<>0) t) a;
 IF recognition IS NULL OR (SELECT sum((j->>'amountILSCents')::numeric) FROM jsonb_array_elements(recognition) j)<>agreement_ils*100 OR EXISTS(SELECT 1 FROM jsonb_array_elements(recognition) j WHERE (j->>'amountILSCents')::numeric<=0 OR (j->>'periodStart')::date<c.start_date OR (j->>'periodEnd')::date>c.end_date OR (j->>'periodStart')::date>(j->>'periodEnd')::date) THEN RAISE EXCEPTION 'Recognition evidence invalid'; END IF;
 -- The manifest must explain every existing voucher and every instrument
 -- of this tenant (single active contract only). No FIFO guessing.
 IF (SELECT count(*) FROM contracts WHERE tenant_id=c.tenant_id AND status='active')<>1 OR EXISTS(SELECT 1 FROM receipt_vouchers a WHERE a.tenant_id=c.tenant_id AND a.contract_id IS DISTINCT FROM c.id) THEN RAISE EXCEPTION 'Ambiguous tenant contract'; END IF;
 IF EXISTS(SELECT 1 FROM cheques a WHERE a.tenant_id=c.tenant_id AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p->'rows') j WHERE (j->>'cheque_id')::int=a.id)) OR (SELECT count(*) FROM jsonb_array_elements(p->'rows') j WHERE j->>'cheque_id' IS NOT NULL)<>(SELECT count(DISTINCT j->>'cheque_id') FROM jsonb_array_elements(p->'rows') j WHERE j->>'cheque_id' IS NOT NULL) THEN RAISE EXCEPTION 'Instrument mapping incomplete or repeated'; END IF;
 FOR x IN SELECT j FROM jsonb_array_elements(p->'rows') j WHERE j->>'cheque_id' IS NOT NULL LOOP
  SELECT * INTO ch FROM cheques WHERE id=(x.j->>'cheque_id')::int;
  IF NOT FOUND OR ch.tenant_id<>c.tenant_id OR ch.currency<>c.currency OR ch.amount<>(x.j->>'amount')::numeric OR ch.cheque_number IS DISTINCT FROM x.j->>'cheque_number' OR ch.due_date IS DISTINCT FROM (x.j->>'cheque_due')::date OR ch.status IS DISTINCT FROM x.j->>'expected_status' OR ch.type<>'incoming' OR ch.status NOT IN('pending','cleared') OR ch.payment_voucher_id IS NOT NULL OR EXISTS(SELECT 1 FROM cheque_collection_attempts a WHERE a.cheque_id=ch.id) THEN RAISE EXCEPTION 'Invalid cheque evidence'; END IF;
  IF ch.status='pending' AND (ch.receipt_voucher_id IS NOT NULL OR ch.bank_account_id IS NOT NULL OR ch.cheque_date>register_date OR EXISTS(SELECT 1 FROM financial_movements f WHERE f.source_type='cheque' AND f.source_id=ch.id)) THEN RAISE EXCEPTION 'Pending cheque already has posting or voucher'; END IF;
  IF ch.status='cleared' AND (ch.receipt_voucher_id IS NULL OR ch.bank_account_id IS NULL) THEN RAISE EXCEPTION 'Cleared cheque has no evidence'; END IF;
 END LOOP;
 FOR v IN SELECT * FROM receipt_vouchers WHERE contract_id=c.id ORDER BY id LOOP
  IF v.currency<>c.currency OR v.tenant_id<>c.tenant_id OR v.amount<=0 OR v.amount_ils<=0 OR v.payment_method NOT IN('cash','bank_transfer','cheque') THEN RAISE EXCEPTION 'Invalid historical receipt'; END IF;
  IF v.payment_method='cheque' THEN
   SELECT * INTO ch FROM cheques WHERE receipt_voucher_id=v.id;
   IF NOT FOUND OR ch.status<>'cleared' OR ch.amount<>v.amount OR ch.amount_ils<>v.amount_ils OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p->'rows') j WHERE (j->>'cheque_id')::int=ch.id) THEN RAISE EXCEPTION 'Missing cleared cheque match'; END IF;
   src:='cheque';sid:=ch.id;SELECT id INTO money_id FROM accounts WHERE legacy_bank_account_id=ch.bank_account_id;
  ELSE
   IF (SELECT coalesce(sum((j->>'amount')::numeric),0) FROM jsonb_array_elements(p->'rows') j WHERE (j->>'receipt_id')::int=v.id)<>v.amount OR EXISTS(SELECT 1 FROM cheques WHERE receipt_voucher_id=v.id) THEN RAISE EXCEPTION 'Receipt allocation manifest mismatch'; END IF;
   src:='receipt';sid:=v.id;money_id:=cash_id;
   IF v.payment_method='bank_transfer' THEN SELECT id INTO money_id FROM accounts WHERE legacy_bank_account_id=v.bank_account_id; END IF;
  END IF;
  IF money_id IS NULL OR (SELECT count(*) FROM financial_movements f WHERE source_type=src AND source_id=sid AND status='posted' AND reverses_id IS NULL AND NOT EXISTS(SELECT 1 FROM financial_movements r WHERE r.reverses_id=f.id))<>2 OR
     (SELECT count(*) FROM financial_movements f WHERE source_type=src AND source_id=sid AND status='posted' AND reverses_id IS NULL AND NOT EXISTS(SELECT 1 FROM financial_movements r WHERE r.reverses_id=f.id) AND f.amount_ils=v.amount_ils AND related_party_type='tenant' AND related_party_id=c.tenant_id AND ((account_id=money_id AND direction='credit') OR (account_id=ar AND direction='debit')) )<>2 OR
     (SELECT count(DISTINCT entry_id) FROM financial_movements f WHERE source_type=src AND source_id=sid AND status='posted' AND reverses_id IS NULL AND NOT EXISTS(SELECT 1 FROM financial_movements r WHERE r.reverses_id=f.id))<>1 OR
     (SELECT coalesce(sum(a.amount_ils),0) FROM receipt_allocations a JOIN rent_charges z ON z.id=a.rent_charge_id WHERE a.receipt_voucher_id=v.id AND z.contract_id=c.id AND z.status<>'cancelled')<>v.amount_ils OR
     EXISTS(SELECT 1 FROM receipt_allocations a JOIN rent_charges z ON z.id=a.rent_charge_id WHERE a.receipt_voucher_id=v.id AND (z.contract_id<>c.id OR z.status='cancelled')) THEN RAISE EXCEPTION 'Original collection or allocation mismatch for voucher %',v.id; END IF;
  -- Validate the complete history of edited ILS receipts. Every original
  -- pair must be exactly balanced; each reversal must match its original,
  -- and a pair may be either fully reversed or wholly active.
  IF c.currency='ILS' AND src='receipt' AND (
   EXISTS(SELECT 1 FROM financial_movements f WHERE f.source_type=src AND f.source_id=sid AND (f.status<>'posted' OR f.entry_id IS NULL OR f.txn_date<>v.date OR f.related_party_type IS DISTINCT FROM 'tenant' OR f.related_party_id IS DISTINCT FROM c.tenant_id OR f.account_id NOT IN (ar,money_id) OR f.amount_ils<=0 OR f.direction NOT IN ('credit','debit')))
   OR EXISTS(SELECT 1 FROM financial_movements f LEFT JOIN financial_movements o ON o.id=f.reverses_id WHERE f.source_type=src AND f.source_id=sid AND f.reverses_id IS NOT NULL AND (o.id IS NULL OR o.source_type<>src OR o.source_id<>sid OR o.reverses_id IS NOT NULL OR o.entry_id IS DISTINCT FROM f.entry_id OR o.account_id<>f.account_id OR o.amount_ils<>f.amount_ils OR o.direction=f.direction OR o.txn_date<>f.txn_date OR o.related_party_id IS DISTINCT FROM f.related_party_id))
   OR EXISTS(SELECT 1 FROM financial_movements f WHERE f.source_type=src AND f.source_id=sid AND f.reverses_id IS NOT NULL GROUP BY f.reverses_id HAVING count(*)<>1)
   OR EXISTS(SELECT 1 FROM financial_movements f WHERE f.source_type=src AND f.source_id=sid AND f.reverses_id IS NULL GROUP BY f.entry_id HAVING count(*)<>2 OR count(*) FILTER(WHERE f.account_id=money_id AND f.direction='credit')<>1 OR count(*) FILTER(WHERE f.account_id=ar AND f.direction='debit')<>1 OR min(f.amount_ils)<>max(f.amount_ils) OR count(*) FILTER(WHERE EXISTS(SELECT 1 FROM financial_movements r WHERE r.reverses_id=f.id)) NOT IN(0,2))
  ) THEN RAISE EXCEPTION 'Edited ILS receipt history is not an exact reversal chain'; END IF;
  -- Foreign cash evidence reader requires the original pair, not a history of
  -- edits. ILS cash may have properly reversed historical pairs.
  IF c.currency<>'ILS' AND (SELECT count(*) FROM financial_movements WHERE source_type=src AND source_id=sid)<>2 THEN RAISE EXCEPTION 'Foreign collection has complex history'; END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p->'rows') j WHERE j->>'receipt_id' IS NOT NULL AND NOT EXISTS(SELECT 1 FROM receipt_vouchers a WHERE a.id=(j->>'receipt_id')::int AND a.contract_id=c.id AND a.payment_method IN('cash','bank_transfer'))) THEN RAISE EXCEPTION 'Receipt not owned'; END IF;
 SELECT md5(coalesce(string_agg(to_jsonb(f)::text,'|' ORDER BY f.id),'')) INTO money_hash FROM financial_movements f JOIN accounts a ON a.id=f.account_id WHERE a.kind IN('cash','bank');
 SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY a.id),'')) INTO receipts_hash FROM receipt_vouchers a WHERE a.contract_id=c.id;
 SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.id),'[]') INTO old_alloc FROM receipt_allocations a JOIN rent_charges z ON z.id=a.rent_charge_id WHERE z.contract_id=c.id AND z.status<>'cancelled';
 SELECT jsonb_agg(to_jsonb(z) ORDER BY z.id) INTO old_charges FROM rent_charges z WHERE z.contract_id=c.id AND z.status<>'cancelled';
 -- Preserve original rows and append exact reversals for all active legs.
 FOR q IN SELECT * FROM rent_charges WHERE contract_id=c.id AND status<>'cancelled' ORDER BY id LOOP
  FOR m IN SELECT * FROM financial_movements f WHERE f.source_type='rent_charge' AND f.source_id=q.id AND f.status='posted' AND f.reverses_id IS NULL AND NOT EXISTS(SELECT 1 FROM financial_movements r WHERE r.reverses_id=f.id) ORDER BY f.id LOOP
   INSERT INTO financial_movements(source_type,source_id,account_id,period_id,txn_date,amount_ils,direction,related_party_type,related_party_id,status,entry_id,reverses_id,created_by,reason)
   VALUES(m.source_type,m.source_id,m.account_id,m.period_id,m.txn_date,m.amount_ils,CASE WHEN m.direction='credit' THEN 'debit' ELSE 'credit' END,m.related_party_type,m.related_party_id,'posted',m.entry_id,m.id,p_actor,'REC-INT-11 reviewed historical rebase');
  END LOOP;
  DELETE FROM receipt_allocations WHERE rent_charge_id=q.id;
  UPDATE rent_charges SET allocated_ils=0,status='cancelled',updated_at=now() WHERE id=q.id;
 END LOOP;
 UPDATE contract_payment_plans SET status='superseded' WHERE contract_id=c.id AND status='approved';
 INSERT INTO contract_payment_plans(contract_id,revision,status,currency,exchange_rate,total,total_ils,recognition_snapshot,revision_reason,created_by)
 VALUES(c.id,rev+1,'approved',c.currency,c.exchange_rate,agreement_total,agreement_ils,recognition,'REC-INT-11 reviewed historical rebase; original recognition preserved',p_actor) RETURNING id INTO pid;
 -- Cumulative exact-cent apportionment, matching the application algorithm.
 FOR x IN SELECT j,ord, (j->>'amount')::numeric nominal,
    floor(sum((j->>'amount')::numeric) over(order by ord)*agreement_ils*100/agreement_total)::bigint hi,
    floor((sum((j->>'amount')::numeric) over(order by ord)-(j->>'amount')::numeric)*agreement_ils*100/agreement_total)::bigint lo
    FROM jsonb_array_elements(p->'rows') WITH ORDINALITY z(j,ord) ORDER BY ord LOOP
  installment_ils:=(x.hi-x.lo)/100.0;
  IF installment_ils<=0 THEN RAISE EXCEPTION 'Zero converted payment'; END IF;
  INSERT INTO contract_payment_installments(plan_id,position,due_date,amount,payment_method)
   VALUES(pid,x.ord,(x.j->>'due')::date,x.nominal,CASE WHEN x.j->>'cheque_id' IS NOT NULL THEN 'cheque' WHEN x.j->>'receipt_id' IS NOT NULL THEN (SELECT payment_method FROM receipt_vouchers WHERE id=(x.j->>'receipt_id')::int) ELSE NULL END) RETURNING id INTO iid;
  SELECT min((j->>'periodStart')::date),max((j->>'periodEnd')::date) INTO first_date,last_date FROM (
    SELECT j,sum((j->>'amountILSCents')::bigint) over(order by ord) hi,sum((j->>'amountILSCents')::bigint) over(order by ord)-(j->>'amountILSCents')::bigint lo FROM jsonb_array_elements(recognition) WITH ORDINALITY z(j,ord)) t WHERE least(t.hi,x.hi)>greatest(t.lo,x.lo);
  IF first_date IS NULL THEN RAISE EXCEPTION 'Recognition crosswalk missing'; END IF;
  INSERT INTO rent_charges(contract_id,tenant_id,period_start,period_end,due_date,amount_ils,allocated_ils,status,kind,payment_installment_id,created_by,notes)
   VALUES(c.id,c.tenant_id,first_date,last_date,(x.j->>'due')::date,installment_ils,0,'open','rent',iid,p_actor,'REC-INT-11 historical rebase') RETURNING id INTO cid;
  FOR y IN SELECT (j->>'periodStart')::date dt,(least(t.hi,x.hi)-greatest(t.lo,x.lo))/100.0 amt FROM (
    SELECT j,sum((j->>'amountILSCents')::bigint) over(order by ord) hi,sum((j->>'amountILSCents')::bigint) over(order by ord)-(j->>'amountILSCents')::bigint lo FROM jsonb_array_elements(recognition) WITH ORDINALITY z(j,ord)) t WHERE least(t.hi,x.hi)>greatest(t.lo,x.lo) LOOP
   journal:=gen_random_uuid()::text;
   INSERT INTO financial_movements(source_type,source_id,account_id,txn_date,amount_ils,direction,related_party_type,related_party_id,status,entry_id,created_by,reason)
   VALUES('rent_charge',cid,ar,y.dt,y.amt,'credit','tenant',c.tenant_id,'posted',journal,p_actor,'REC-INT-11 recognition'),('rent_charge',cid,income,y.dt,y.amt,'debit','tenant',c.tenant_id,'posted',journal,p_actor,'REC-INT-11 recognition');
  END LOOP;
  vid:=NULL; src:='receipt';sid:=NULL;settlement_date:=NULL;
  IF x.j->>'cheque_id' IS NOT NULL THEN
   SELECT * INTO ch FROM cheques WHERE id=(x.j->>'cheque_id')::int;
   IF ch.status='pending' THEN
    -- Explicitly register an existing uncollected instrument, not a receipt
    -- of money. Registration date is today, physical dates unchanged.
    SELECT coalesce(max((regexp_match(voucher_number,'^RV-'||extract(year from register_date)::int||'-([0-9]+)$'))[1]::bigint),0)+1 INTO seq FROM receipt_vouchers;
    vn:='RV-'||extract(year from register_date)::int||'-'||lpad(seq::text,6,'0');
    INSERT INTO receipt_vouchers(voucher_number,date,payer_name,tenant_id,contract_id,amount,currency,exchange_rate,amount_ils,payment_method,cheque_number,bank_name,cheque_date,due_date,account_holder_name,notes)
     VALUES(vn,register_date,(SELECT name FROM tenants WHERE id=c.tenant_id),c.tenant_id,c.id,ch.amount,ch.currency,ch.exchange_rate,ch.amount_ils,'cheque',ch.cheque_number,ch.bank_name,ch.cheque_date,ch.due_date,ch.drawer_name,'REC-INT-11 registration of existing pending instrument; no collection') RETURNING id INTO vid;
    UPDATE cheques SET receipt_voucher_id=vid,updated_at=now() WHERE id=ch.id;
    INSERT INTO installment_cheque_links(cheque_id,payment_installment_id,created_by) VALUES(ch.id,iid,p_actor);
    INSERT INTO audit_log(action,entity_type,entity_id,user_id,user_name,details) VALUES('UPDATE','cheque',ch.id,p_actor,'REC-INT-11 historical reconciliation',jsonb_build_object('operation','pending_instrument_registration','receiptId',vid,'installmentId',iid,'originalDueDate',ch.due_date)::text);
    pending_count:=pending_count+1; CONTINUE;
   END IF;
   vid:=ch.receipt_voucher_id;src:='cheque';sid:=ch.id;
   SELECT min(txn_date) INTO settlement_date FROM financial_movements WHERE source_type='cheque' AND source_id=ch.id;
   IF settlement_date<ch.due_date OR (SELECT count(DISTINCT txn_date) FROM financial_movements WHERE source_type='cheque' AND source_id=ch.id)<>1 THEN RAISE EXCEPTION 'Clearing date not evidenced'; END IF;
   INSERT INTO installment_cheque_links(cheque_id,payment_installment_id,created_by) VALUES(ch.id,iid,p_actor);
   INSERT INTO cheque_collection_attempts(cheque_id,attempt_number,event_type,event_date,original_due_date,request_key,reason,bank_account_id,actual_booked_ils,created_by)
    VALUES(ch.id,1,'cleared',settlement_date,ch.due_date,'historical-adoption','Existing cleared journal; presentation not inferred',ch.bank_account_id,ch.amount_ils,p_actor);
   cleared_count:=cleared_count+1;
  ELSIF x.j->>'receipt_id' IS NOT NULL THEN vid:=(x.j->>'receipt_id')::int;sid:=vid;
  END IF;
  IF vid IS NULL THEN CONTINUE; END IF;
  SELECT * INTO v FROM receipt_vouchers WHERE id=vid;
  settlement_date:=coalesce(settlement_date,v.date);
  SELECT coalesce(settled_contract_amount,0),coalesce(booked_applied_ils,0) INTO nominal_used,booked_used FROM receipt_contract_settlements WHERE receipt_voucher_id=vid;
  nominal_used:=coalesce(nominal_used,0);booked_used:=coalesce(booked_used,0);
  booked:=floor((nominal_used+x.nominal)*v.amount_ils*100/v.amount)/100-booked_used;
  delta:=booked-installment_ils;
  IF booked<=0 OR nominal_used+x.nominal>v.amount OR (c.currency='ILS' AND delta<>0) THEN RAISE EXCEPTION 'Settlement exceeds source'; END IF;
  INSERT INTO receipt_allocations(receipt_voucher_id,rent_charge_id,amount_ils) VALUES(vid,cid,installment_ils);
  UPDATE rent_charges SET allocated_ils=installment_ils,status='settled' WHERE id=cid;
  INSERT INTO receipt_contract_settlements(receipt_voucher_id,contract_id,contract_currency,effective_date,applied_receipt_amount,unallocated_receipt_amount,settled_contract_amount,booked_applied_ils,settlement_ils,unallocated_booked_ils,created_by)
   VALUES(vid,c.id,c.currency,settlement_date,x.nominal,v.amount-x.nominal,x.nominal,booked,installment_ils,v.amount_ils-booked,p_actor)
   ON CONFLICT(receipt_voucher_id) DO UPDATE SET applied_receipt_amount=receipt_contract_settlements.applied_receipt_amount+excluded.applied_receipt_amount,unallocated_receipt_amount=receipt_contract_settlements.unallocated_receipt_amount-excluded.applied_receipt_amount,settled_contract_amount=receipt_contract_settlements.settled_contract_amount+excluded.settled_contract_amount,booked_applied_ils=receipt_contract_settlements.booked_applied_ils+excluded.booked_applied_ils,settlement_ils=receipt_contract_settlements.settlement_ils+excluded.settlement_ils,unallocated_booked_ils=receipt_contract_settlements.unallocated_booked_ils-excluded.booked_applied_ils;
  key:='rec-int11-'||c.id||'-'||x.ord;
  IF delta<>0 THEN
   SELECT id INTO fxaccount FROM accounts WHERE code=CASE WHEN delta>0 THEN '4200' ELSE '5200' END;
   IF fxaccount IS NULL THEN RAISE EXCEPTION 'Missing FX account'; END IF;
   journal:=gen_random_uuid()::text;
   IF src='cheque' THEN key:='legacy-cheque-fx:'||sid; ELSE key:='foreign-credit:'||vid||':'||encode(sha256(convert_to(key,'UTF8')),'hex'); END IF;
   INSERT INTO financial_movements(source_type,source_id,account_id,txn_date,amount_ils,direction,related_party_type,related_party_id,status,entry_id,created_by,reason,reference,idempotency_key)
   VALUES(src,sid,ar,settlement_date,abs(delta),CASE WHEN delta>0 THEN 'credit' ELSE 'debit' END,'tenant',c.tenant_id,'posted',journal,p_actor,'REC-INT-11 historical FX','credit application',key||':0'),
         (src,sid,fxaccount,settlement_date,abs(delta),CASE WHEN delta>0 THEN 'debit' ELSE 'credit' END,'tenant',c.tenant_id,'posted',journal,p_actor,'REC-INT-11 historical FX','credit application',key||':1');
  END IF;
  IF src='receipt' AND c.currency='ILS' THEN
   INSERT INTO audit_log(action,entity_type,entity_id,user_id,user_name,details) VALUES('UPDATE','receipt_credit_application',vid,p_actor,'REC-INT-11 historical reconciliation',jsonb_build_object('contractId',c.id,'receiptVoucherId',vid,'installmentId',iid,'expectedActiveRevision',rev+1,'expectedAvailableCents',((v.amount-nominal_used)*100)::bigint,'amountCents',(x.nominal*100)::bigint,'date',settlement_date,'requestKey','rec-int11-'||c.id||'-'||x.ord,'reason','reviewed historical rebase')::text);
  ELSIF src='receipt' AND c.currency<>'ILS' THEN
   INSERT INTO audit_log(action,entity_type,entity_id,user_id,user_name,details) VALUES('UPDATE','foreign_credit_application',vid,p_actor,'REC-INT-11 historical reconciliation',jsonb_build_object('contractId',c.id,'receiptVoucherId',vid,'installmentId',iid,'chargeId',cid,'amountCents',(x.nominal*100)::bigint,'bookedCents',(booked*100)::bigint,'settlementCents',(installment_ils*100)::bigint,'date',settlement_date,'requestKey','rec-int11-'||c.id||'-'||x.ord,'request','reviewed historical rebase')::text);
  END IF;
  fx_total:=fx_total+delta;received:=received+installment_ils;paid_count:=paid_count+1;
 END LOOP;
 UPDATE tenants SET balance=balance-fx_total WHERE id=c.tenant_id;
 -- The original receipt records must be byte-identical; new pending vouchers
 -- are excluded by the recorded ID set. Ledger cash/bank rows unchanged.
 IF money_hash IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(f)::text,'|' ORDER BY f.id),'')) FROM financial_movements f JOIN accounts a ON a.id=f.account_id WHERE a.kind IN('cash','bank')) OR receipts_hash IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY a.id),'')) FROM receipt_vouchers a WHERE a.contract_id=c.id AND NOT EXISTS(SELECT 1 FROM cheques h WHERE h.receipt_voucher_id=a.id AND h.status='pending')) THEN RAISE EXCEPTION 'Money or original receipt changed'; END IF;
 SELECT jsonb_agg(jsonb_build_object('periodStart',dt,'periodEnd',coalesce(next_dt-1,c.end_date),'amountILSCents',(amt*100)::bigint) ORDER BY dt) INTO revenue_after FROM (SELECT dt,amt,lead(dt) over(order by dt) next_dt FROM (SELECT f.txn_date dt,sum(CASE WHEN f.direction='debit' THEN f.amount_ils ELSE -f.amount_ils END) amt FROM financial_movements f JOIN rent_charges z ON z.id=f.source_id WHERE f.source_type='rent_charge' AND z.contract_id=c.id AND f.account_id=income GROUP BY f.txn_date HAVING sum(CASE WHEN f.direction='debit' THEN f.amount_ils ELSE -f.amount_ils END)<>0) t) a;
 IF recognition IS DISTINCT FROM revenue_after OR (SELECT sum(z.amount_ils) FROM rent_charges z WHERE z.contract_id=c.id AND z.status<>'cancelled')<>agreement_ils OR EXISTS(SELECT 1 FROM rent_charges z WHERE z.contract_id=c.id AND z.allocated_ils<>(SELECT coalesce(sum(a.amount_ils),0) FROM receipt_allocations a WHERE a.rent_charge_id=z.id)) OR EXISTS(SELECT 1 FROM financial_movements f WHERE f.status='posted' GROUP BY f.entry_id HAVING sum(CASE WHEN f.direction='credit' THEN f.amount_ils ELSE -f.amount_ils END)<>0) OR EXISTS(SELECT 1 FROM receipt_contract_settlements WHERE contract_id=c.id AND (unallocated_receipt_amount<>0 OR unallocated_booked_ils<>0)) THEN RAISE EXCEPTION 'Recognition, ledger or allocation invariant failed'; END IF;
 INSERT INTO audit_log(action,entity_type,entity_id,user_id,user_name,details) VALUES('UPDATE','historical_schedule_rebase',c.id,p_actor,'REC-INT-11 historical reconciliation',jsonb_build_object('oldCharges',old_charges,'oldAllocations',old_alloc,'oldRevision',rev,'newPlanId',pid,'manifest',p,'recognition',recognition,'fx',fx_total)::text);
 RETURN jsonb_build_object('contract_id',c.id,'revision',rev+1,'rows',jsonb_array_length(p->'rows'),'paid_rows',paid_count,'pending_cheques',pending_count,'cleared_cheques',cleared_count,'settled_ils',received,'remaining_ils',agreement_ils-received,'fx_ils',fx_total,'money_unchanged',true,'recognition_unchanged',true);
END $$;
