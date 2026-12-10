-- Legacy accrual correction, NOT a contractual discount.
-- Mirrors the approved legacy rent-charge PATCH accounting: append reversals
-- of the original open-period journal and a replacement journal; no receipt edit.
CREATE OR REPLACE FUNCTION pg_temp.rec_int_11_accrual_correction(
  p_charge_id integer, p_contract_id integer, p_tenant_id integer, p_old_amount numeric,
  p_new_amount numeric, p_expected_allocated numeric, p_expected_due date,
  p_approved_contract_total numeric, p_request_key text, p_reason text
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE q rent_charges%ROWTYPE; c contracts%ROWTYPE; m financial_movements%ROWTYPE;
  ar integer; income integer; n integer; active_n integer; entry text; period integer;
  money_before text; allocation_before text; receipts_before text; new_entry text;
  total_after numeric; prior_audit integer;
BEGIN
  IF p_charge_id IS NULL OR p_contract_id IS NULL OR p_tenant_id IS NULL OR p_old_amount IS NULL OR p_new_amount IS NULL OR p_expected_allocated IS NULL
    OR p_old_amount<=p_new_amount OR p_new_amount<=0 OR p_expected_allocated<0 OR p_expected_allocated>p_new_amount
    OR p_approved_contract_total IS NULL OR p_approved_contract_total<=0 OR p_expected_due IS NULL
    OR p_request_key IS NULL OR p_request_key !~ '^[a-zA-Z0-9-]{16,80}$' OR p_reason IS NULL OR btrim(p_reason)='' THEN
    RAISE EXCEPTION 'Invalid explicit accrual correction';
  END IF;
  LOCK TABLE contracts, rent_charges, receipt_allocations, receipt_vouchers, cheques,
    financial_movements, financial_periods, accounts, charge_adjustments, contract_payment_plans,
    contract_payment_installments, installment_cheque_links, receipt_contract_settlements IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  SELECT * INTO q FROM rent_charges rc WHERE rc.id=p_charge_id;
  IF NOT FOUND OR q.contract_id IS DISTINCT FROM p_contract_id OR q.tenant_id IS DISTINCT FROM p_tenant_id
    OR q.kind<>'rent' OR q.status='cancelled' OR q.payment_installment_id IS NOT NULL
    OR q.due_date IS DISTINCT FROM p_expected_due OR q.allocated_ils IS DISTINCT FROM p_expected_allocated
    THEN RAISE EXCEPTION 'Charge evidence changed'; END IF;
  SELECT * INTO c FROM contracts x WHERE x.id=p_contract_id;
  IF NOT FOUND OR c.tenant_id IS DISTINCT FROM p_tenant_id OR c.status<>'active' OR c.currency<>'ILS'
    OR c.rent_basis<>'annual' OR c.rent_amount_ils<>p_approved_contract_total THEN RAISE EXCEPTION 'Approved annual contract total changed'; END IF;
  IF EXISTS(SELECT 1 FROM contract_payment_plans p WHERE p.contract_id=c.id AND p.status='approved')
    OR EXISTS(SELECT 1 FROM charge_adjustments a WHERE a.charge_id=q.id)
    OR EXISTS(SELECT 1 FROM receipt_allocations a JOIN receipt_contract_settlements s ON s.receipt_voucher_id=a.receipt_voucher_id WHERE a.rent_charge_id=q.id)
    OR coalesce((SELECT sum(a.amount_ils) FROM receipt_allocations a WHERE a.rent_charge_id=q.id),0)<>p_expected_allocated
    OR EXISTS(SELECT 1 FROM receipt_allocations a JOIN receipt_vouchers v ON v.id=a.receipt_voucher_id WHERE a.rent_charge_id=q.id AND (v.contract_id IS DISTINCT FROM c.id OR v.tenant_id IS DISTINCT FROM c.tenant_id))
    THEN RAISE EXCEPTION 'Protected or inconsistent legacy charge'; END IF;
  SELECT id INTO ar FROM accounts WHERE code='1100';
  SELECT id INTO income FROM accounts WHERE code='4000';
  IF ar IS NULL OR income IS NULL THEN RAISE EXCEPTION 'Missing system accounts'; END IF;
  SELECT count(*) INTO prior_audit FROM audit_log a WHERE a.entity_type='rent_charge' AND a.entity_id=q.id AND a.user_id=0
    AND a.details::jsonb->>'operation'='legacy_accrual_correction' AND a.details::jsonb->>'requestKey'=p_request_key
    AND (a.details::jsonb->'before'->>'amountILS')::numeric=p_old_amount AND (a.details::jsonb->'after'->>'amountILS')::numeric=p_new_amount;
  IF q.amount_ils=p_new_amount AND prior_audit=1 THEN
    IF (SELECT coalesce(sum(CASE WHEN direction='credit' THEN amount_ils ELSE -amount_ils END),0) FROM financial_movements WHERE source_type='rent_charge' AND source_id=q.id AND account_id=ar AND status='posted')<>p_new_amount
       THEN RAISE EXCEPTION 'Previously corrected charge journal mismatch'; END IF;
    RETURN jsonb_build_object('already_corrected',true,'charge_id',q.id,'amount_ils',p_new_amount);
  END IF;
  IF q.amount_ils<>p_old_amount OR prior_audit<>0 THEN RAISE EXCEPTION 'Stale correction'; END IF;
  IF EXISTS(SELECT 1 FROM financial_periods p WHERE p.status='closed' AND p_expected_due BETWEEN p.start_date AND p.end_date) THEN RAISE EXCEPTION 'Closed period'; END IF;
  SELECT p.id INTO period FROM financial_periods p WHERE p_expected_due BETWEEN p.start_date AND p.end_date;
  SELECT count(*),count(DISTINCT entry_id),min(entry_id) INTO n,active_n,entry FROM financial_movements WHERE source_type='rent_charge' AND source_id=q.id;
  IF n<>2 OR active_n<>1 OR entry IS NULL
    OR (SELECT count(*) FROM financial_movements WHERE source_type='rent_charge' AND source_id=q.id AND status='posted' AND reverses_id IS NULL AND txn_date=p_expected_due AND amount_ils=p_old_amount AND related_party_type='tenant' AND related_party_id=c.tenant_id AND ((account_id=ar AND direction='credit') OR (account_id=income AND direction='debit')))<>2
    OR NOT EXISTS(SELECT 1 FROM financial_movements WHERE source_type='rent_charge' AND source_id=q.id AND account_id=ar AND direction='credit')
    OR NOT EXISTS(SELECT 1 FROM financial_movements WHERE source_type='rent_charge' AND source_id=q.id AND account_id=income AND direction='debit')
    THEN RAISE EXCEPTION 'Original journal is not one exact accrual pair'; END IF;
  SELECT sum(rc.amount_ils)-p_old_amount+p_new_amount INTO total_after FROM rent_charges rc WHERE rc.contract_id=c.id AND rc.kind='rent' AND rc.status<>'cancelled';
  IF total_after<>p_approved_contract_total THEN RAISE EXCEPTION 'Corrected charges do not equal approved total'; END IF;
  SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY a.id),'')) INTO money_before FROM financial_movements a WHERE a.account_id NOT IN (ar,income);
  SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY a.id),'')) INTO allocation_before FROM receipt_allocations a;
  SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY a.id),'')) INTO receipts_before FROM receipt_vouchers a;
  FOR m IN SELECT * FROM financial_movements WHERE source_type='rent_charge' AND source_id=q.id ORDER BY id LOOP
    INSERT INTO financial_movements(source_type,source_id,account_id,period_id,txn_date,amount_ils,direction,related_party_type,related_party_id,reference,status,entry_id,reverses_id,created_by,reason)
    VALUES(m.source_type,m.source_id,m.account_id,coalesce(period,m.period_id),m.txn_date,m.amount_ils,CASE WHEN m.direction='credit' THEN 'debit' ELSE 'credit' END,m.related_party_type,m.related_party_id,m.reference,'posted',m.entry_id,m.id,NULL,'REC-INT-11 legacy accrual correction: '||p_request_key);
  END LOOP;
  new_entry:=gen_random_uuid()::text;
  INSERT INTO financial_movements(source_type,source_id,account_id,period_id,txn_date,amount_ils,direction,related_party_type,related_party_id,status,entry_id,created_by,reason)
  VALUES('rent_charge',q.id,ar,period,p_expected_due,p_new_amount,'credit','tenant',c.tenant_id,'posted',new_entry,NULL,'REC-INT-11 legacy accrual correction: '||p_request_key),
        ('rent_charge',q.id,income,period,p_expected_due,p_new_amount,'debit','tenant',c.tenant_id,'posted',new_entry,NULL,'REC-INT-11 legacy accrual correction: '||p_request_key);
  UPDATE rent_charges SET amount_ils=p_new_amount,status=CASE WHEN p_expected_allocated=p_new_amount THEN 'settled' ELSE 'open' END WHERE id=q.id;
  INSERT INTO audit_log(action,entity_type,entity_id,user_id,user_name,details)
  VALUES('UPDATE','rent_charge',q.id,0,'REC-INT-11 authorized maintenance',jsonb_build_object('operation','legacy_accrual_correction','requestKey',p_request_key,'before',jsonb_build_object('amountILS',q.amount_ils,'dueDate',q.due_date,'allocatedILS',q.allocated_ils),'after',jsonb_build_object('amountILS',p_new_amount,'dueDate',q.due_date,'allocatedILS',q.allocated_ils),'reason',p_reason,'originalEntry',entry,'replacementEntry',new_entry)::text);
  IF money_before IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY a.id),'')) FROM financial_movements a WHERE a.account_id NOT IN (ar,income))
     OR allocation_before IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY a.id),'')) FROM receipt_allocations a)
     OR receipts_before IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY a.id),'')) FROM receipt_vouchers a)
     OR EXISTS(SELECT 1 FROM financial_movements WHERE entry_id IN (entry,new_entry) GROUP BY entry_id HAVING sum(CASE WHEN direction='credit' THEN amount_ils ELSE -amount_ils END)<>0)
     OR (SELECT sum(CASE WHEN direction='credit' THEN amount_ils ELSE -amount_ils END) FROM financial_movements WHERE source_type='rent_charge' AND source_id=q.id AND account_id=ar AND status='posted')<>p_new_amount
     THEN RAISE EXCEPTION 'Correction violated money, allocation or journal invariant'; END IF;
  RETURN jsonb_build_object('already_corrected',false,'charge_id',q.id,'amount_ils',p_new_amount,'receivable_change',p_new_amount-p_old_amount,'remaining',p_new_amount-p_expected_allocated,'contract_total',total_after,'money_unchanged',true);
END $$;
