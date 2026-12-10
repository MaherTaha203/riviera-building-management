import {createHash} from "node:crypto";
import {db,auditLogTable,receiptAllocationsTable,rentChargesTable,receiptVouchersTable,receiptContractSettlementsTable,financialMovementsTable} from "@workspace/db";
import {and,eq,or} from "drizzle-orm";
import {paymentAmountCents as cents} from "./paymentPlan";
import {requireSystemAccountId,SYSTEM_ACCOUNTS,resolveCashAccountId,resolveBankAccountId} from "./accounts";
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];
type Voucher=typeof receiptVouchersTable.$inferSelect;
type Settlement=typeof receiptContractSettlementsTable.$inferSelect;
const conflict=(message:string)=>Object.assign(new Error(message),{status:409,expose:true});
const positive=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0&&n<=99_999_999_999_999;
export const foreignCreditKey=(id:number,key:string)=>"foreign-credit:"+id+":"+createHash("sha256").update(key).digest("hex");
export type ForeignApplication={id:number;contractId:number;receiptVoucherId:number;installmentId:number;chargeId:number;amountCents:number;bookedCents:number;settlementCents:number;date:string;requestKey:string;request:string;release?:{date:string;requestKey:string;request:string}};
export async function foreignCreditEvidence(tx:Tx,v:Voucher,contract:{id:number;tenantId:number;currency:string},s:Settlement|undefined){
 if(!["USD","JOD"].includes(contract.currency)||v.currency!==contract.currency||v.tenantId!==contract.tenantId||(v.contractId!=null&&v.contractId!==contract.id)||!["cash","bank_transfer"].includes(v.paymentMethod))throw conflict("رصيد العملة يحتاج سنداً وعقداً بنفس العملة");
 const events=await tx.select().from(auditLogTable).where(and(eq(auditLogTable.entityId,v.id),or(eq(auditLogTable.entityType,"foreign_credit_application"),eq(auditLogTable.entityType,"foreign_credit_release")))).orderBy(auditLogTable.id);
 const apps:ForeignApplication[]=[];
 for(const e of events){
  let d;try{d=JSON.parse(e.details??"");}catch{throw conflict("سجل تخصيص العملة غير قابل للتدقيق");}
  if(!d||d.contractId!==contract.id||d.receiptVoucherId!==v.id||typeof d.requestKey!=="string"||typeof d.request!=="string"||typeof d.date!=="string")throw conflict("هوية سجل تخصيص العملة غير مطابقة");
  if(e.entityType==="foreign_credit_application"){
   if(!positive(d.installmentId)||!positive(d.chargeId)||!positive(d.amountCents)||!positive(d.bookedCents)||!positive(d.settlementCents)||d.date<v.date||apps.some(a=>a.requestKey===d.requestKey))throw conflict("قيم تخصيص العملة غير مطابقة");
   apps.push({...d,id:e.id,release:undefined});
  }else{
   const a=apps.find(x=>x.id===d.applicationId);
   if(!a||a.release||a.chargeId!==d.chargeId||d.date<a.date)throw conflict("تحرير تخصيص عملة غير مطابق");
   a.release={date:d.date,requestKey:d.requestKey,request:d.request};
  }
 }
 const nominal=cents(v.amount),booked=cents(v.amountILS);
 if(nominal<=0||booked<=0||Number(v.exchangeRate)<=0)throw conflict("قيمة سند العملة غير صالحة");
 const moneyId=v.paymentMethod==="cash"?await resolveCashAccountId(tx):v.bankAccountId==null?null:await resolveBankAccountId(tx,v.bankAccountId);
 const ar=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE);
 const movements=await tx.select().from(financialMovementsTable).where(and(eq(financialMovementsTable.sourceType,"receipt"),eq(financialMovementsTable.sourceId,v.id)));
 const consumed=new Set<number>();
 const signed=(m:typeof financialMovementsTable.$inferSelect)=>m.direction==="credit"?cents(m.amountILS):-cents(m.amountILS);
 for(const a of apps){
  const delta=a.bookedCents-a.settlementCents,key=foreignCreditKey(v.id,a.requestKey);
  if(delta===0)continue;
  const gain=await requireSystemAccountId(tx,delta>0?SYSTEM_ACCOUNTS.FX_GAIN:SYSTEM_ACCOUNTS.FX_LOSS);
  const legs=[movements.find(m=>m.idempotencyKey===key+":0"),movements.find(m=>m.idempotencyKey===key+":1")];
  const [x,y]=legs;
  if(!x||!y||x.accountId!==ar||y.accountId!==gain||signed(x)!==delta||signed(y)!==-delta||x.entryId==null||x.entryId!==y.entryId||legs.some(m=>!m||m.reversesId!=null||m.status!=="posted"||m.txnDate!==a.date||m.relatedPartyType!=="tenant"||m.relatedPartyId!==v.tenantId))throw conflict("قيد فرق العملة غير مطابق");
  for(const m of [x,y]){
   consumed.add(m.id);
   const rev=movements.filter(r=>r.reversesId===m.id);
   if(a.release){
    if(rev.length!==1||rev[0].accountId!==m.accountId||rev[0].entryId!==m.entryId||signed(rev[0])!==-signed(m)||rev[0].status!=="posted"||rev[0].txnDate!==a.release.date||rev[0].relatedPartyType!==m.relatedPartyType||rev[0].relatedPartyId!==m.relatedPartyId)throw conflict("قيد عكس فرق العملة غير مطابق");
    consumed.add(rev[0].id);
   }else if(rev.length)throw conflict("فرق العملة معكوس دون تحرير موثق");
  }
 }
 const original=movements.filter(m=>!consumed.has(m.id));
 if(moneyId==null||original.length!==2||original[0].entryId==null||original[0].entryId!==original[1].entryId||original.some(m=>m.reversesId!=null||m.status!=="posted"||m.txnDate!==v.date||m.relatedPartyType!=="tenant"||m.relatedPartyId!==v.tenantId||cents(m.amountILS)!==booked)||!original.some(m=>m.accountId===moneyId&&signed(m)===booked)||!original.some(m=>m.accountId===ar&&signed(m)===-booked))throw conflict("قيد القبض الأصلي بالعملة غير مثبت");
 const active=apps.filter(a=>!a.release);
 const applied=active.reduce((n,a)=>n+a.amountCents,0),bookedApplied=active.reduce((n,a)=>n+a.bookedCents,0),settlement=active.reduce((n,a)=>n+a.settlementCents,0);
 if(applied>nominal||bookedApplied>booked||!Number.isSafeInteger(settlement)||((applied===nominal)!==(bookedApplied===booked)))throw conflict("إجماليات الرصيد غير مطابقة");
 const alloc=await tx.select({chargeId:receiptAllocationsTable.rentChargeId,amount:receiptAllocationsTable.amountILS,contractId:rentChargesTable.contractId,tenantId:rentChargesTable.tenantId,kind:rentChargesTable.kind,status:rentChargesTable.status}).from(receiptAllocationsTable).innerJoin(rentChargesTable,eq(receiptAllocationsTable.rentChargeId,rentChargesTable.id)).where(eq(receiptAllocationsTable.receiptVoucherId,v.id));
 const expected=new Map<number,number>();for(const a of active)expected.set(a.chargeId,(expected.get(a.chargeId)??0)+a.settlementCents);
 if(alloc.length!==expected.size||alloc.some(a=>a.contractId!==contract.id||a.tenantId!==contract.tenantId||a.kind!=="rent"||a.status==="cancelled"||expected.get(a.chargeId)!==cents(a.amount))||new Set(alloc.map(a=>a.chargeId)).size!==alloc.length)throw conflict("التخصيص التاريخي يحتاج مصالحة قبل استخدام الرصيد بالعملة");
 if(s){
  if(v.contractId!==contract.id||s.contractId!==contract.id||s.contractCurrency!==contract.currency||cents(s.appliedReceiptAmount)!==applied||cents(s.settledContractAmount)!==applied||cents(s.bookedAppliedILS)!==bookedApplied||cents(s.settlementILS)!==settlement||cents(s.unallocatedReceiptAmount)!==nominal-applied||cents(s.unallocatedBookedILS)!==booked-bookedApplied)throw conflict("بيانات تسوية رصيد العملة غير مطابقة");
 }else if(apps.length||alloc.length)throw conflict("رصيد العملة له تخصيص غير مثبت");
 return {apps,active,applied,available:nominal-applied,bookedApplied,availableBooked:booked-bookedApplied,settlement,s};
}
