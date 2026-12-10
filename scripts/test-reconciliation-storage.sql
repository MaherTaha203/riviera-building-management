-- REC-INT-01: synthetic fixture rolled back in a subtransaction on success.
DO $rec$
DECLARE
  f integer := -170018001;
  q integer := -170018002;
  i integer := -170018003;
  m text := 'REC-INT-01-SYNTHETIC';
BEGIN
  BEGIN
    INSERT INTO users(id,username,name,password_hash) VALUES(f,m,m,'not-a-login');
    INSERT INTO tenants(id,name,phone) VALUES(f,m,'000');
    INSERT INTO units(id,unit_number,floor,area) VALUES(f,m,'1',1);
    INSERT INTO contracts(id,contract_number,tenant_id,unit_id,start_date,end_date,rent_amount,rent_amount_ils,currency,exchange_rate)
      VALUES(f,m,f,f,'2026-01-01','2026-12-31',200,720,'USD',3.6);
    INSERT INTO contract_payment_plans(id,contract_id,revision,status,currency,exchange_rate,total,total_ils,created_by)
      VALUES(f,f,1,'approved','USD',3.6,200,720,f);
    INSERT INTO contract_payment_installments(id,plan_id,position,due_date,amount)
      VALUES(f,f,1,'2026-06-01',100),(i,f,2,'2026-12-01',100);
    INSERT INTO receipt_vouchers(id,voucher_number,date,payer_name,tenant_id,contract_id,amount,currency,exchange_rate,amount_ils)
      VALUES(f,m,'2026-06-01',m,f,f,100,'USD',3.7,370);
    INSERT INTO cheques(id,cheque_number,type,amount,currency,exchange_rate,amount_ils,bank_name,cheque_date,due_date,drawer_name,tenant_id)
      VALUES(f,m,'incoming',50,'USD',3.7,185,m,'2026-05-01','2026-06-01',m,f),
            (q,m||'-2','incoming',50,'USD',3.7,185,m,'2026-05-01','2026-06-01',m,f);
    INSERT INTO installment_cheque_links(cheque_id,payment_installment_id,created_by)
      VALUES(f,f,f),(q,f,f);
    IF (SELECT count(*) FROM installment_cheque_links WHERE payment_installment_id=f) <> 2 THEN
      RAISE EXCEPTION 'split cheque links not retained';
    END IF;
    BEGIN
      INSERT INTO installment_cheque_links(cheque_id,payment_installment_id,created_by) VALUES(f,i,f);
      RAISE EXCEPTION 'duplicate cheque accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
      UPDATE installment_cheque_links SET payment_installment_id=-170019999 WHERE cheque_id=f;
      RAISE EXCEPTION 'orphan installment accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    INSERT INTO receipt_contract_settlements(receipt_voucher_id,contract_id,contract_currency,effective_date,applied_receipt_amount,unallocated_receipt_amount,settled_contract_amount,booked_applied_ils,settlement_ils,unallocated_booked_ils,created_by)
      VALUES(f,f,'USD','2026-06-01',100,0,100,370,360,0,f);
    IF NOT EXISTS (SELECT 1 FROM receipt_contract_settlements WHERE receipt_voucher_id=f AND booked_applied_ils-settlement_ils=10.00) THEN
      RAISE EXCEPTION 'positive FX mismatch';
    END IF;
    UPDATE receipt_contract_settlements SET applied_receipt_amount=50,unallocated_receipt_amount=50,settled_contract_amount=50,booked_applied_ils=185,settlement_ils=190,unallocated_booked_ils=185 WHERE receipt_voucher_id=f;
    IF NOT EXISTS (SELECT 1 FROM receipt_contract_settlements WHERE receipt_voucher_id=f AND booked_applied_ils-settlement_ils=-5.00 AND unallocated_booked_ils=185.00) THEN
      RAISE EXCEPTION 'negative FX or credit mismatch';
    END IF;
    BEGIN
      UPDATE receipt_contract_settlements SET unallocated_booked_ils=-0.01 WHERE receipt_voucher_id=f;
      RAISE EXCEPTION 'negative credit accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      UPDATE receipt_contract_settlements SET contract_currency='' WHERE receipt_voucher_id=f;
      RAISE EXCEPTION 'empty currency accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      DELETE FROM receipt_vouchers WHERE id=f;
      RAISE EXCEPTION 'linked receipt deletion accepted';
    EXCEPTION WHEN foreign_key_violation OR SQLSTATE '23001' THEN NULL;
    END;
    -- Retry history: same original cheque, different attempts and dates.
    INSERT INTO cheque_collection_attempts(cheque_id,attempt_number,event_type,event_date,original_due_date,request_key,reason,created_by)
      VALUES(f,1,'requested','2026-06-18','2026-06-01','retry-1','synthetic request',f),
            (f,1,'cancelled','2026-06-17','2026-06-01','cancel-1','synthetic cancellation',f),
            (f,2,'requested','2026-06-25','2026-06-01','retry-2','synthetic retry',f);
    IF (SELECT count(*) FROM cheque_collection_attempts WHERE cheque_id=f) <> 3
       OR (SELECT due_date FROM cheques WHERE id=f) <> DATE '2026-06-01'
       OR (SELECT payment_installment_id FROM installment_cheque_links WHERE cheque_id=f) <> f THEN
      RAISE EXCEPTION 'retry history or original identity lost';
    END IF;
    BEGIN
      INSERT INTO cheque_collection_attempts(cheque_id,attempt_number,event_type,event_date,original_due_date,request_key,reason,created_by)
        VALUES(f,2,'requested','2026-06-26','2026-06-01','retry-2-new','duplicate event',f);
      RAISE EXCEPTION 'duplicate attempt event accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO cheque_collection_attempts(cheque_id,attempt_number,event_type,event_date,original_due_date,request_key,reason,created_by)
        VALUES(f,3,'requested','2026-06-27','2026-06-01','retry-2','duplicate request',f);
      RAISE EXCEPTION 'duplicate request key accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO cheque_collection_attempts(cheque_id,attempt_number,event_type,event_date,original_due_date,request_key,reason,created_by)
        VALUES(f,2,'cleared','2026-06-25','2026-06-01','invalid-clear','missing bank',f);
      RAISE EXCEPTION 'collection without bank accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    RAISE EXCEPTION USING ERRCODE='ZQ001', MESSAGE='rollback successful fixture';
  EXCEPTION WHEN SQLSTATE 'ZQ001' THEN NULL;
  END;
  IF EXISTS (SELECT 1 FROM users WHERE id=f) OR EXISTS (SELECT 1 FROM receipt_contract_settlements WHERE receipt_voucher_id=f) OR EXISTS (SELECT 1 FROM installment_cheque_links WHERE cheque_id=f) OR EXISTS (SELECT 1 FROM cheque_collection_attempts WHERE cheque_id=f) THEN
    RAISE EXCEPTION 'fixture cleanup failed';
  END IF;
  RAISE NOTICE 'REC-INT-01 storage constraint tests passed';
END
$rec$;
