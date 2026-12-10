import {canonicalInstallmentId} from "./paymentPlanLinks";
import {db,contractsTable,receiptVouchersTable,receiptContractSettlementsTable,receiptAllocationsTable,rentChargesTable,financialMovementsTable,chequesTable,chargeAdjustmentsTable,auditLogTable} from "@workspace/db";
import {and,eq,ne,or,isNull,sql} from "drizzle-orm";
import {approvedPaymentSchedule,lockTenantReceivables} from "./receivables";
import {scopedAllocationTotals,reservedChequeMinor} from "./scopedAllocationTotals";
import {paymentAmountCents as cents} from "./paymentPlan";
import {resolveBankAccountId,resolveCashAccountId,requireSystemAccountId,SYSTEM_ACCOUNTS} from "./accounts";
import {resolvePeriodForDate} from "./ledger";
import {readReport} from "./reportRead";
import {logAction} from "./audit";
import type {JwtPayload} from "./auth";
const fail=(status:number,message:string)=>Object.assign(new Error(message),{status,expose:true});
const conflict=(message:string)=>fail(409,message);
const money=(v:number)=>(v/100).toFixed(2);
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];
type Voucher=typeof receiptVouchersTable.$inferSelect;
type Contract=typeof contractsTable.$inferSelect;
async function creditEvidence(tx:Tx,v:Voucher,c:Contract){
 if(c.currency!=="ILS"||v.currency!=="ILS"||Number(v.exchangeRate)!==1||cents(v.amount)!==cents(v.amountILS)||v.tenantId!==c.tenantId||(v.contractId!=null&&v.contractId!==c.id)||!["cash","bank_transfer"].includes(v.paymentMethod))throw conflict("الرصيد يجب أن يكون قبضاً مباشراً بالشيكل لنفس المستأجر والعقد");
 if((await tx.select({id:chequesTable.id}).from(chequesTable).where(eq(chequesTable.receiptVoucherId,v.id))).length)throw conflict("رصيد شيك يحتاج مصالحة مستقلة");
 const movements=await tx.select().from(financialMovementsTable).where(and(eq(financialMovementsTable.sourceType,"receipt"),eq(financialMovementsTable.sourceId,v.id)));
 const moneyId=v.paymentMethod==="cash"?await resolveCashAccountId(tx):v.bankAccountId==null?null:await resolveBankAccountId(tx,v.bankAccountId);
 const ar=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE);
 const amount=cents(v.amountILS);
 if(moneyId==null||movements.length!==2||new Set(movements.map(m=>m.entryId)).size!==1||movements.some(m=>m.reversesId!=null||m.status!=="posted"||m.txnDate!==v.date||m.relatedPartyType!=="tenant"||m.relatedPartyId!==v.tenantId||cents(m.amountILS)!==amount)||!movements.some(m=>m.accountId===moneyId&&m.direction==="credit")||!movements.some(m=>m.accountId===ar&&m.direction==="debit"))throw conflict("قيد القبض الأصلي يحتاج تدقيقاً؛ لا يُفترض رصيد من قيمة السند فقط");
 const [s]=await tx.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,v.id));
 const alloc=await tx.select({amount:receiptAllocationsTable.amountILS,contractId:rentChargesTable.contractId,tenantId:rentChargesTable.tenantId,status:rentChargesTable.status,kind:rentChargesTable.kind,installmentId:rentChargesTable.paymentInstallmentId}).from(receiptAllocationsTable).innerJoin(rentChargesTable,eq(rentChargesTable.id,receiptAllocationsTable.rentChargeId)).where(eq(receiptAllocationsTable.receiptVoucherId,v.id));
 const applied=alloc.reduce((n,r)=>n+cents(r.amount),0);
 if(applied>amount||alloc.some(r=>r.contractId!==c.id||r.tenantId!==c.tenantId||r.status==="cancelled"||r.kind!=="rent"||r.installmentId==null))throw conflict("تخصيص سابق غير متوافق");
 if(!s&&applied!==0)throw conflict("تخصيص تاريخي موجود؛ يحتاج مصالحة مستقلة");
 if(s&&(v.contractId!==c.id||s.contractId!==c.id||s.contractCurrency!=="ILS"||cents(s.appliedReceiptAmount)!==applied||cents(s.settledContractAmount)!==applied||cents(s.settlementILS)!==applied||cents(s.bookedAppliedILS)!==applied||cents(s.unallocatedBookedILS)!==amount-applied||cents(s.unallocatedReceiptAmount)!==amount-applied))throw conflict("بيانات التسوية السابقة غير مطابقة");
 return {s,applied,available:amount-applied};
}
export async function reviewScopedCredits(contractId:number){
 return readReport(async tx=>{
  const [c]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId));
  if(!c)throw fail(404,"العقد غير موجود");
  const vouchers=await tx.select().from(receiptVouchersTable).where(and(eq(receiptVouchersTable.tenantId,c.tenantId),or(isNull(receiptVouchersTable.contractId),eq(receiptVouchersTable.contractId,c.id))));
  const candidates=[];
  for(const v of vouchers){
   try{const e=await creditEvidence(tx,v,c);if(e.available>0)candidates.push({receiptVoucherId:v.id,voucherNumber:v.voucherNumber,date:v.date,availableCents:e.available,eligible:true});}
   catch(e){if((e as {status?:number}).status!==409)throw e;candidates.push({receiptVoucherId:v.id,voucherNumber:v.voucherNumber,date:v.date,availableCents:null,eligible:false,reason:(e as Error).message});}
  }
  return {contractId,currency:c.currency,candidates};
 });
}
type Apply={receiptVoucherId:number;installmentId:number;expectedActiveRevision:number;expectedAvailableCents:number;amountCents:number;date:string;requestKey:string;reason:string};
export async function applyScopedCredit(contractId:number,input:Apply,user:JwtPayload){
 return db.transaction(async tx=>{
  const [v]=await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id,input.receiptVoucherId)).for("update");
  if(!v||v.tenantId==null)throw fail(404,"سند الرصيد غير موجود");
  await lockTenantReceivables(tx,v.tenantId);
  const [c]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId)).for("update");
  if(!c||c.tenantId!==v.tenantId||c.status!=="active")throw conflict("العقد غير مطابق");
  const details=JSON.stringify({contractId,...input});
  const previous=await tx.select({details:auditLogTable.details}).from(auditLogTable).where(and(eq(auditLogTable.entityType,"receipt_credit_application"),eq(auditLogTable.entityId,v.id)));
  for(const p of previous){let d;try{d=JSON.parse(p.details??"");}catch{continue;}if(d?.requestKey===input.requestKey){if(p.details!==details)throw conflict("معرف الطلب مستخدم لعملية مختلفة");return {alreadyApplied:true,receiptVoucherId:v.id};}}
  const e=await creditEvidence(tx,v,c);
  if(e.available!==input.expectedAvailableCents||input.amountCents>e.available||input.date<v.date)throw conflict("الرصيد أو تاريخ التطبيق تغير");
  const plan=await approvedPaymentSchedule(tx,c),row=plan?.installments.find(r=>r.id===input.installmentId);
  if(!row||plan?.plan.revision!==input.expectedActiveRevision||row.amountCents!==row.amountILSCents)throw conflict("الدفعة المعتمدة غير مطابقة");
  const stableId=await canonicalInstallmentId(tx,c.id,row);
  const [charge]=await tx.select().from(rentChargesTable).where(and(eq(rentChargesTable.contractId,c.id),eq(rentChargesTable.paymentInstallmentId,stableId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).for("update");
  if(!charge||charge.tenantId!==c.tenantId||cents(charge.amountILS)!==row.amountILSCents||charge.dueDate!==row.dueDate||charge.dueDate>input.date)throw conflict("الاستحقاق غير مطابق أو غير صادر");
  if((await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,charge.id))).length)throw conflict("استحقاق معدل يحتاج مراجعة");
  const totals=await scopedAllocationTotals(tx,charge,c,stableId),reserved=await reservedChequeMinor(tx,stableId,c.currency);
  if(BigInt(totals.directMinor)+reserved+BigInt(input.amountCents)>BigInt(row.amountCents)||totals.settledCents+input.amountCents>row.amountILSCents)throw conflict("المبلغ يتجاوز المتاح بعد حجز الشيكات");
  await resolvePeriodForDate(tx,input.date);
  if(v.contractId==null){await resolvePeriodForDate(tx,v.date);await tx.update(receiptVouchersTable).set({contractId:c.id}).where(eq(receiptVouchersTable.id,v.id));}
  const applied=e.applied+input.amountCents,left=e.available-input.amountCents;
  const projection={appliedReceiptAmount:money(applied),unallocatedReceiptAmount:money(left),settledContractAmount:money(applied),bookedAppliedILS:money(applied),settlementILS:money(applied),unallocatedBookedILS:money(left)};
  if(e.s)await tx.update(receiptContractSettlementsTable).set(projection).where(eq(receiptContractSettlementsTable.receiptVoucherId,v.id));
  else await tx.insert(receiptContractSettlementsTable).values({receiptVoucherId:v.id,contractId:c.id,contractCurrency:"ILS",effectiveDate:v.date,createdBy:user.userId,...projection});
  const [prior]=await tx.select().from(receiptAllocationsTable).where(and(eq(receiptAllocationsTable.receiptVoucherId,v.id),eq(receiptAllocationsTable.rentChargeId,charge.id)));
  if(prior)await tx.update(receiptAllocationsTable).set({amountILS:money(cents(prior.amountILS)+input.amountCents)}).where(eq(receiptAllocationsTable.id,prior.id));
  else await tx.insert(receiptAllocationsTable).values({receiptVoucherId:v.id,rentChargeId:charge.id,amountILS:money(input.amountCents)});
  const next=totals.settledCents+input.amountCents;
  await tx.update(rentChargesTable).set({allocatedILS:money(next),status:next===row.amountILSCents?"settled":"open"}).where(eq(rentChargesTable.id,charge.id));
  await logAction(user,"UPDATE","receipt_credit_application",v.id,details,tx);
  return {alreadyApplied:false,receiptVoucherId:v.id,availableCents:left};
 });
}
