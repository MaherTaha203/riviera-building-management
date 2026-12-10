-- REC-INT-05: realized FX accounts, no movements, no balance changes.
INSERT INTO accounts(type,code,name,is_system,currency,opening_balance_ils,opening_source)
VALUES ('income','4200','أرباح فروق الصرف المحققة',true,'ILS',0,'REC-INT FX'),
       ('expense','5200','خسائر فروق الصرف المحققة',true,'ILS',0,'REC-INT FX')
ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint
DO $fx$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM accounts WHERE code='4200' AND type='income' AND kind IS NULL AND is_system AND is_active AND currency='ILS')
 OR NOT EXISTS(SELECT 1 FROM accounts WHERE code='5200' AND type='expense' AND kind IS NULL AND is_system AND is_active AND currency='ILS')
 THEN RAISE EXCEPTION 'REC-INT FX system accounts conflict'; END IF;
END
$fx$;
