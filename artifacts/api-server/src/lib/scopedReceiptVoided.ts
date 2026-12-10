import {sql} from "drizzle-orm";
export const scopedReceiptVoided=sql<boolean>`exists(select 1 from financial_movements r join financial_movements o on o.id=r.reverses_id where o.source_type='receipt' and o.source_id="receipt_vouchers"."id" and o.idempotency_key like 'scoped-receipt:%' and r.reason like 'scoped-void:%' and r.status='posted')`;

export const scopedReceiptOrigin=sql<boolean>`exists(select 1 from financial_movements o where o.source_type='receipt' and o.source_id="receipt_vouchers"."id" and o.idempotency_key like 'scoped-receipt:%' and o.status='posted')`;
