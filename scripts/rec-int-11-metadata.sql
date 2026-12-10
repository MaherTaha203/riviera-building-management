-- REC-INT-11: explicit, reviewed metadata-only reconciliation.
-- Session-local helper: not a migration; never runs automatically on production.
-- Input manifests must be supplied outside the repository.
CREATE OR REPLACE FUNCTION pg_temp.rec_int_11_metadata(receipts jsonb, instruments jsonb)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r record; v receipt_vouchers%ROWTYPE; c contracts%ROWTYPE; ch cheques%ROWTYPE;
  changed_receipts integer:=0; changed_cheques integer:=0;
  before_receipts bigint; before_cheques bigint; before_ledger text; before_alloc text; before_charges text;
BEGIN
  IF jsonb_typeof(receipts) IS DISTINCT FROM 'array' OR jsonb_typeof(instruments) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Manifest must contain arrays'; END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(receipts)) <> (SELECT count(DISTINCT x->>'id') FROM jsonb_array_elements(receipts) x)
    OR (SELECT count(*) FROM jsonb_array_elements(instruments)) <> (SELECT count(DISTINCT x->>'id') FROM jsonb_array_elements(instruments) x) THEN RAISE EXCEPTION 'Duplicate or missing manifest ID'; END IF;
  -- Short maintenance transaction; fail rather than wait behind concurrent writers.
  LOCK TABLE contracts, receipt_vouchers, cheques, rent_charges, receipt_allocations,
    financial_movements, financial_periods, installment_cheque_links, receipt_contract_settlements,
    cheque_collection_attempts IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  SELECT count(*) INTO before_receipts FROM receipt_vouchers;
  SELECT count(*) INTO before_cheques FROM cheques;
  SELECT md5(coalesce(string_agg(to_jsonb(m)::text,'|' ORDER BY id),'')) INTO before_ledger FROM financial_movements m;
  SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY id),'')) INTO before_alloc FROM receipt_allocations a;
  SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY id),'')) INTO before_charges FROM rent_charges a;
  FOR r IN SELECT * FROM jsonb_to_recordset(receipts) AS x(id integer,tenant_id integer,contract_id integer,currency text,amount numeric,booked numeric,receipt_date date) LOOP
    SELECT * INTO v FROM receipt_vouchers WHERE id=r.id;
    IF NOT FOUND OR v.tenant_id IS DISTINCT FROM r.tenant_id OR v.currency IS DISTINCT FROM r.currency
      OR v.amount IS DISTINCT FROM r.amount OR v.amount_ils IS DISTINCT FROM r.booked OR v.date IS DISTINCT FROM r.receipt_date
      OR (v.contract_id IS NOT NULL AND v.contract_id IS DISTINCT FROM r.contract_id) THEN RAISE EXCEPTION 'Receipt % changed',r.id; END IF;
    SELECT * INTO c FROM contracts WHERE id=r.contract_id;
    IF NOT FOUND OR c.tenant_id IS DISTINCT FROM r.tenant_id OR c.currency IS DISTINCT FROM r.currency
      OR c.status<>'active' OR v.date<c.start_date OR v.date>c.end_date THEN RAISE EXCEPTION 'Contract evidence % invalid',r.id; END IF;
    IF EXISTS(SELECT 1 FROM receipt_allocations a JOIN rent_charges rc ON rc.id=a.rent_charge_id WHERE a.receipt_voucher_id=v.id AND (rc.contract_id<>c.id OR rc.tenant_id<>c.tenant_id OR rc.status='cancelled'))
      OR coalesce((SELECT sum(amount_ils) FROM receipt_allocations WHERE receipt_voucher_id=v.id),0)>v.amount_ils
      OR EXISTS(SELECT 1 FROM receipt_contract_settlements s WHERE s.receipt_voucher_id=v.id AND s.contract_id<>c.id)
      OR EXISTS(SELECT 1 FROM cheques q WHERE q.receipt_voucher_id=v.id AND (q.tenant_id IS DISTINCT FROM v.tenant_id OR q.currency<>v.currency OR q.amount<>v.amount))
      THEN RAISE EXCEPTION 'Receipt % allocation or instrument mismatch',v.id; END IF;
    IF v.contract_id IS NULL THEN
      IF EXISTS(SELECT 1 FROM financial_periods p WHERE p.status='closed' AND v.date BETWEEN p.start_date AND p.end_date) THEN RAISE EXCEPTION 'Receipt % in closed period',v.id; END IF;
      UPDATE receipt_vouchers SET contract_id=c.id WHERE id=v.id;
      INSERT INTO audit_log(action,entity_type,entity_id,user_id,user_name,details)
      VALUES('UPDATE','receipt_voucher',v.id,0,'REC-INT-11 authorized maintenance',jsonb_build_object('operation','contract_attribution','before',v.contract_id,'after',c.id,'source','explicit reviewed reconciliation')::text);
      changed_receipts:=changed_receipts+1;
    END IF;
  END LOOP;
  FOR r IN SELECT * FROM jsonb_to_recordset(instruments) AS x(id integer,tenant_id integer,currency text,amount numeric,old_number text,new_number text,old_due date,new_due date) LOOP
    SELECT * INTO ch FROM cheques WHERE id=r.id;
    IF NOT FOUND OR ch.tenant_id IS DISTINCT FROM r.tenant_id OR ch.currency IS DISTINCT FROM r.currency OR ch.amount IS DISTINCT FROM r.amount
      OR ch.status<>'pending' OR ch.type<>'incoming' OR ch.receipt_voucher_id IS NOT NULL OR ch.payment_voucher_id IS NOT NULL OR ch.bank_account_id IS NOT NULL
      OR r.new_number IS NULL OR btrim(r.new_number)='' OR r.new_due IS NULL OR r.new_due<ch.cheque_date
      OR EXISTS(SELECT 1 FROM installment_cheque_links l WHERE l.cheque_id=ch.id)
      OR EXISTS(SELECT 1 FROM cheque_collection_attempts a WHERE a.cheque_id=ch.id)
      OR EXISTS(SELECT 1 FROM financial_movements m WHERE m.source_type='cheque' AND m.source_id=ch.id)
      THEN RAISE EXCEPTION 'Instrument % is not an unchanged unposted pending instrument',r.id; END IF;
    IF ch.cheque_number=r.new_number AND ch.due_date=r.new_due THEN CONTINUE; END IF;
    IF ch.cheque_number IS DISTINCT FROM r.old_number OR ch.due_date IS DISTINCT FROM r.old_due THEN RAISE EXCEPTION 'Instrument % stale review',r.id; END IF;
    IF EXISTS(SELECT 1 FROM financial_periods p WHERE p.status='closed' AND (ch.due_date BETWEEN p.start_date AND p.end_date OR r.new_due BETWEEN p.start_date AND p.end_date)) THEN RAISE EXCEPTION 'Instrument % in closed period',r.id; END IF;
    UPDATE cheques SET cheque_number=r.new_number,due_date=r.new_due,updated_at=now() WHERE id=ch.id;
    INSERT INTO audit_log(action,entity_type,entity_id,user_id,user_name,details)
    VALUES('UPDATE','cheque',ch.id,0,'REC-INT-11 authorized maintenance',jsonb_build_object('operation','reviewed_pending_instrument_metadata','before',jsonb_build_object('number',ch.cheque_number,'due',ch.due_date),'after',jsonb_build_object('number',r.new_number,'due',r.new_due),'source','explicit reviewed reconciliation')::text);
    changed_cheques:=changed_cheques+1;
  END LOOP;
  IF before_receipts<>(SELECT count(*) FROM receipt_vouchers) OR before_cheques<>(SELECT count(*) FROM cheques)
    OR before_ledger IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(m)::text,'|' ORDER BY id),'')) FROM financial_movements m)
    OR before_alloc IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY id),'')) FROM receipt_allocations a)
    OR before_charges IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(a)::text,'|' ORDER BY id),'')) FROM rent_charges a)
    THEN RAISE EXCEPTION 'Metadata reconciliation changed financial facts'; END IF;
  RETURN jsonb_build_object('receipts_changed',changed_receipts,'cheques_changed',changed_cheques,'ledger_unchanged',true,'allocations_unchanged',true,'charges_unchanged',true);
END $$;
