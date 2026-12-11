import {canonicalInstallmentId} from "./paymentPlanLinks";
import {db,tenantsTable,contractsTable,receiptVouchersTable,receiptContractSettlementsTable,receiptAllocationsTable,rentChargesTable,financialMovementsTable,chequesTable,chargeAdjustmentsTable,auditLogTable,contractPaymentPlansTable,contractPaymentInstallmentsTable} from "@workspace/db";
import {and,eq,ne,or,isNull,sql} from "drizzle-orm";
import {approvedPaymentSchedule,lockTenantReceivables} from "./receivables";
import {scopedAllocationTotals,reservedChequeMinor} from "./scopedAllocationTotals";
import {paymentAmountCents as cents} from "./paymentPlan";
import {resolveBankAccountId,resolveCashAccountId,requireSystemAccountId,SYSTEM_ACCOUNTS} from "./accounts";
import {resolvePeriodForDate,postJournalEntry,reverseMovement} from "./ledger";
import {foreignCreditEvidence,foreignCreditKey} from "./foreignCreditEvidence";
import {settlementAmounts} from "./settlementAmounts";
import {readReport} from "./reportRead";
import {logAction} from "./audit";
import type {JwtPayload} from "./auth";
const fail=(status:number,message:string)=>Object.assign(new Error(message),{status,expose:true});
const conflict=(message:string)=>fail(409,message);
const money=(v:number)=>(v/100).toFixed(2);
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];
type Voucher=typeof receiptVouchersTable.$inferSelect;
type Contract=typeof contractsTable.$inferSelect;
/** Validate every original and reversal, not merely the net amount. An edited
 * legacy direct receipt may have several complete, fully reversed pairs. */
function exactDirectReceiptEvidence(movements:typeof financialMovementsTable.$inferSelect[],moneyId:number,ar:number,v:Voucher){
 const originals=movements.filter(m=>m.reversesId==null);
 const byId=new Map(originals.map(m=>[m.id,m]));
 const reversed=new Set<number>();
 if(movements.some(m=>m.status!=="posted"||m.entryId==null||m.txnDate!==v.date||m.relatedPartyType!=="tenant"||m.relatedPartyId!==v.tenantId||![moneyId,ar].includes(m.accountId)||cents(m.amountILS)<=0||!["credit","debit"].includes(m.direction)))return false;
 for(const r of movements.filter(m=>m.reversesId!=null)){
  const original=byId.get(r.reversesId!);
  if(!original||reversed.has(original.id)||r.entryId!==original.entryId||r.accountId!==original.accountId||r.direction===original.direction||cents(r.amountILS)!==cents(original.amountILS))return false;
  reversed.add(original.id);
 }
 const groups=new Map<string,typeof originals>();
 for(const m of originals){const list=groups.get(m.entryId!)??[];list.push(m);groups.set(m.entryId!,list);}
 let active=0;
 for(const rows of groups.values()){
  if(rows.length!==2||!rows.some(m=>m.accountId===moneyId&&m.direction==="credit")||!rows.some(m=>m.accountId===ar&&m.direction==="debit")||cents(rows[0].amountILS)!==cents(rows[1].amountILS)||reversed.has(rows[0].id)!==reversed.has(rows[1].id))return false;
  if(!reversed.has(rows[0].id)){active++;if(cents(rows[0].amountILS)!==cents(v.amountILS))return false;}
 }
 return active===1;
}
async function creditEvidence(tx:Tx,v:Voucher,c:Contract){
 if(c.currency!=="ILS"||v.currency!=="ILS"||Number(v.exchangeRate)!==1||cents(v.amount)!==cents(v.amountILS)||v.tenantId!==c.tenantId||(v.contractId!=null&&v.contractId!==c.id)||!["cash","bank_transfer"].includes(v.paymentMethod))throw conflict("الرصيد يجب أن يكون قبضاً مباشراً بالشيكل لنفس المستأجر والعقد");
 if((await tx.select({id:chequesTable.id}).from(chequesTable).where(eq(chequesTable.receiptVoucherId,v.id))).length)throw conflict("رصيد شيك يحتاج مصالحة مستقلة");
 const movements=await tx.select().from(financialMovementsTable).where(and(eq(financialMovementsTable.sourceType,"receipt"),eq(financialMovementsTable.sourceId,v.id)));
 const moneyId=v.paymentMethod==="cash"?await resolveCashAccountId(tx):v.bankAccountId==null?null:await resolveBankAccountId(tx,v.bankAccountId);
 const ar=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE);
 const amount=cents(v.amountILS);
 if(moneyId==null||!exactDirectReceiptEvidence(movements,moneyId,ar,v))throw conflict("قيد القبض الأصلي يحتاج تدقيقاً؛ لا يُفترض رصيد من قيمة السند فقط");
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
  const creditBalances:Record<number,number>={};
  const foreignApplications:Array<{id:number;receiptVoucherId:number;installmentId:number;amountCents:number;date:string}>=[];
  for(const v of vouchers){
   try{
    if(c.currency!=="ILS"){
     const [s]=await tx.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,v.id));
     if((await tx.select({id:chequesTable.id}).from(chequesTable).where(eq(chequesTable.receiptVoucherId,v.id))).length)throw conflict("رصيد شيك يحتاج مصالحة مستقلة");
     const e=await foreignCreditEvidence(tx,v,c,s);creditBalances[v.id]=e.available;
     if(e.available>0)candidates.push({receiptVoucherId:v.id,voucherNumber:v.voucherNumber,date:v.date,availableCents:e.available,availableBookedCents:e.availableBooked,eligible:true});
     foreignApplications.push(...e.active.map(a=>({id:a.id,receiptVoucherId:v.id,installmentId:a.installmentId,amountCents:a.amountCents,date:a.date})));
    }else{
     const e=await creditEvidence(tx,v,c);creditBalances[v.id]=e.available;if(e.available>0)candidates.push({receiptVoucherId:v.id,voucherNumber:v.voucherNumber,date:v.date,availableCents:e.available,eligible:true});
    }
   }
   catch(e){if((e as {status?:number}).status!==409)throw e;candidates.push({receiptVoucherId:v.id,voucherNumber:v.voucherNumber,date:v.date,availableCents:null,eligible:false,reason:(e as Error).message});}
  }
  const events=await tx.select({id:auditLogTable.id,receiptVoucherId:auditLogTable.entityId,type:auditLogTable.entityType,details:auditLogTable.details}).from(auditLogTable).where(or(eq(auditLogTable.entityType,"receipt_credit_application"),eq(auditLogTable.entityType,"receipt_credit_release")));
  const parsed=events.flatMap(event=>{try{return [{...event,data:JSON.parse(event.details??"")}];}catch{return [];}});
  const applications=parsed.filter(e=>e.type==="receipt_credit_application"&&e.data?.contractId===c.id&&!parsed.some(r=>r.type==="receipt_credit_release"&&r.data?.applicationId===e.id)).map(e=>({id:e.id,receiptVoucherId:e.receiptVoucherId,installmentId:e.data.installmentId,amountCents:e.data.amountCents,date:e.data.date}));
  return {contractId,currency:c.currency,candidates,applications:c.currency==="ILS"?applications:foreignApplications,creditBalances};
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
  if(c.currency!=="ILS")return applyForeignCredit(tx,v,c,input,user);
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

type Release={receiptVoucherId:number;applicationId:number;expectedActiveRevision:number;expectedAvailableCents:number;date:string;requestKey:string;reason:string};
/** Undo exactly one reviewed allocation, not the collection. Original credit
 * remains attached to its contract. The audit entry is the immutable identity
 * of the application, including when the active schedule has been revised. */
export async function releaseScopedCredit(contractId:number,input:Release,user:JwtPayload){
 return db.transaction(async tx=>{
  const [v]=await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id,input.receiptVoucherId)).for("update");
  if(!v||v.tenantId==null)throw fail(404,"سند الرصيد غير موجود");
  await lockTenantReceivables(tx,v.tenantId);
  const [c]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId)).for("update");
  if(!c||c.tenantId!==v.tenantId||v.contractId!==c.id||c.status!=="active")throw conflict("العقد أو السند غير مطابق");
  if(c.currency!=="ILS")return releaseForeignCredit(tx,v,c,input,user);
  const details=JSON.stringify({contractId,...input});
  const releases=await tx.select().from(auditLogTable).where(and(eq(auditLogTable.entityType,"receipt_credit_release"),eq(auditLogTable.entityId,v.id)));
  for(const r of releases){
   let d;try{d=JSON.parse(r.details??"");}catch{throw conflict("سجل تحرير سابق غير قابل للتدقيق");}
   if(d?.requestKey===input.requestKey){if(d.request!==details)throw conflict("معرف الطلب مستخدم لعملية مختلفة");return {alreadyReleased:true,receiptVoucherId:v.id};}
   if(d?.applicationId===input.applicationId)throw conflict("تم تحرير هذا التخصيص سابقاً");
  }
  const [original]=await tx.select().from(auditLogTable).where(and(eq(auditLogTable.id,input.applicationId),eq(auditLogTable.entityType,"receipt_credit_application"),eq(auditLogTable.entityId,v.id)));
  let a;try{a=JSON.parse(original?.details??"");}catch{throw conflict("سجل التخصيص الأصلي غير مطابق");}
  if(!a||a.contractId!==contractId||a.receiptVoucherId!==v.id||!Number.isSafeInteger(a.amountCents)||a.amountCents<=0||input.date<a.date)throw conflict("هوية التخصيص أو التاريخ غير مطابق");
  const e=await creditEvidence(tx,v,c);
  if(!e.s||e.available!==input.expectedAvailableCents||e.applied<a.amountCents)throw conflict("الرصيد تغير؛ أعد المراجعة");
  const [historical]=await tx.select({row:contractPaymentInstallmentsTable,plan:contractPaymentPlansTable}).from(contractPaymentInstallmentsTable).innerJoin(contractPaymentPlansTable,eq(contractPaymentPlansTable.id,contractPaymentInstallmentsTable.planId)).where(and(eq(contractPaymentInstallmentsTable.id,a.installmentId),eq(contractPaymentPlansTable.contractId,c.id)));
  if(!historical||historical.plan.revision!==a.expectedActiveRevision)throw conflict("الدفعة الأصلية غير مطابقة");
  const stableId=await canonicalInstallmentId(tx,c.id,historical.row);
  const plan=await approvedPaymentSchedule(tx,c);
  if(!plan||plan.plan.revision!==input.expectedActiveRevision)throw conflict("تغير الإصدار المعتمد");
  const [charge]=await tx.select().from(rentChargesTable).where(and(eq(rentChargesTable.contractId,c.id),eq(rentChargesTable.paymentInstallmentId,stableId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).for("update");
  const row=plan.installments.find(r=>r.id===stableId||r.carriedInstallmentId===stableId||r.carriedChargeId===charge?.id);
  if(!charge||!row||charge.tenantId!==c.tenantId||cents(charge.amountILS)!==row.amountILSCents||charge.dueDate!==row.dueDate)throw conflict("الاستحقاق الحالي غير مطابق");
  if((await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,charge.id))).length)throw conflict("استحقاق معدل يحتاج مراجعة");
  const totals=await scopedAllocationTotals(tx,charge,c,stableId);
  const allocations=await tx.select().from(receiptAllocationsTable).where(and(eq(receiptAllocationsTable.receiptVoucherId,v.id),eq(receiptAllocationsTable.rentChargeId,charge.id)));
  if(allocations.length!==1||cents(allocations[0].amountILS)<a.amountCents||totals.directMinor<a.amountCents||totals.settledCents<a.amountCents)throw conflict("التخصيص الحالي لا يغطي المبلغ الأصلي");
  await resolvePeriodForDate(tx,input.date);
  const left=e.available+a.amountCents,applied=e.applied-a.amountCents,remainingAllocation=cents(allocations[0].amountILS)-a.amountCents;
  await tx.update(receiptContractSettlementsTable).set({appliedReceiptAmount:money(applied),unallocatedReceiptAmount:money(left),settledContractAmount:money(applied),bookedAppliedILS:money(applied),settlementILS:money(applied),unallocatedBookedILS:money(left)}).where(eq(receiptContractSettlementsTable.receiptVoucherId,v.id));
  if(remainingAllocation===0)await tx.delete(receiptAllocationsTable).where(eq(receiptAllocationsTable.id,allocations[0].id));
  else await tx.update(receiptAllocationsTable).set({amountILS:money(remainingAllocation)}).where(eq(receiptAllocationsTable.id,allocations[0].id));
  await tx.update(rentChargesTable).set({allocatedILS:money(totals.settledCents-a.amountCents),status:"open"}).where(eq(rentChargesTable.id,charge.id));
  await logAction(user,"UPDATE","receipt_credit_release",v.id,JSON.stringify({contractId,requestKey:input.requestKey,applicationId:input.applicationId,chargeId:charge.id,amountCents:a.amountCents,request:details}),tx);
  return {alreadyReleased:false,receiptVoucherId:v.id,availableCents:left};
 });
}

async function foreignEvidence(tx:Tx,v:Voucher,c:Contract){
 if((await tx.select({id:chequesTable.id}).from(chequesTable).where(eq(chequesTable.receiptVoucherId,v.id))).length)throw conflict("رصيد شيك يحتاج مصالحة مستقلة");
 const [s]=await tx.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,v.id));
 return foreignCreditEvidence(tx,v,c,s);
}
function foreignProjection(e:{applied:number;available:number;bookedApplied:number;availableBooked:number;settlement:number},nominal:number,booked:number,settlement:number){
 return {appliedReceiptAmount:money(e.applied+nominal),unallocatedReceiptAmount:money(e.available-nominal),settledContractAmount:money(e.applied+nominal),bookedAppliedILS:money(e.bookedApplied+booked),settlementILS:money(e.settlement+settlement),unallocatedBookedILS:money(e.availableBooked-booked)};
}
async function applyForeignCredit(tx:Tx,v:Voucher,c:Contract,input:Apply,user:JwtPayload){
 const e=await foreignEvidence(tx,v,c),request=JSON.stringify({contractId:c.id,...input});
 const prior=e.apps.find(a=>a.requestKey===input.requestKey);
 if(prior){if(prior.request!==request)throw conflict("معرف الطلب مستخدم لعملية مختلفة");return {alreadyApplied:true,receiptVoucherId:v.id};}
 if(e.available!==input.expectedAvailableCents||input.amountCents>e.available||input.date<v.date||e.available<=0)throw conflict("رصيد العملة تغير؛ أعد المراجعة");
 const plan=await approvedPaymentSchedule(tx,c),row=plan?.installments.find(r=>r.id===input.installmentId);
 if(!row||plan?.plan.revision!==input.expectedActiveRevision)throw conflict("الدفعة المعتمدة غير مطابقة");
 const stableId=await canonicalInstallmentId(tx,c.id,row);
 const [charge]=await tx.select().from(rentChargesTable).where(and(eq(rentChargesTable.contractId,c.id),eq(rentChargesTable.paymentInstallmentId,stableId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).for("update");
 if(!charge||charge.tenantId!==c.tenantId||cents(charge.amountILS)!==row.amountILSCents||charge.dueDate!==row.dueDate||charge.dueDate>input.date)throw conflict("الاستحقاق غير مطابق أو غير صادر");
 if((await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,charge.id))).length)throw conflict("استحقاق معدل يحتاج مراجعة");
 const totals=await scopedAllocationTotals(tx,charge,c,stableId),reserved=await reservedChequeMinor(tx,stableId,c.currency);
 if(BigInt(totals.directMinor)+reserved+BigInt(input.amountCents)>BigInt(row.amountCents))throw conflict("المبلغ يتجاوز المتاح بعد حجز الشيكات");
 const booked=Number(BigInt(input.amountCents)*BigInt(e.availableBooked)/BigInt(e.available));
 if(booked<=0||(input.amountCents<e.available&&booked===e.availableBooked))throw conflict("المبلغ أصغر من دقة تسوية العملة");
 const a=settlementAmounts({installmentMinor:row.amountCents,installmentCents:row.amountILSCents,settledMinor:totals.settledMinor,settledCents:totals.settledCents,receiptMinor:input.amountCents,bookedCents:booked});
 if(a.unallocatedMinor!==0||a.settlementCents<=0)throw conflict("المبلغ يتجاوز الدفعة");
 await resolvePeriodForDate(tx,input.date);
 if(v.contractId==null){await resolvePeriodForDate(tx,v.date);await tx.update(receiptVouchersTable).set({contractId:c.id}).where(eq(receiptVouchersTable.id,v.id));}
 if(a.fxCents!==0){
  const ar=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE),fx=await requireSystemAccountId(tx,a.fxCents>0?SYSTEM_ACCOUNTS.FX_GAIN:SYSTEM_ACCOUNTS.FX_LOSS);
  const party={relatedPartyType:"tenant",relatedPartyId:c.tenantId,reference:"credit application",reason:input.reason};
  await postJournalEntry(tx,[{accountId:ar,direction:a.fxCents>0?"credit":"debit",amountILS:Math.abs(a.fxCents)/100,...party},{accountId:fx,direction:a.fxCents>0?"debit":"credit",amountILS:Math.abs(a.fxCents)/100,...party}],{sourceType:"receipt",sourceId:v.id,txnDate:input.date,createdBy:user.userId,idempotencyKey:foreignCreditKey(v.id,input.requestKey)});
  await tx.update(tenantsTable).set({balance:sql`${tenantsTable.balance}-${a.fxCents/100}`}).where(eq(tenantsTable.id,c.tenantId));
 }
 const projection=foreignProjection(e,input.amountCents,booked,a.settlementCents);
 if(e.s)await tx.update(receiptContractSettlementsTable).set(projection).where(eq(receiptContractSettlementsTable.receiptVoucherId,v.id));
 else await tx.insert(receiptContractSettlementsTable).values({receiptVoucherId:v.id,contractId:c.id,contractCurrency:c.currency,effectiveDate:v.date,createdBy:user.userId,...projection});
 const [old]=await tx.select().from(receiptAllocationsTable).where(and(eq(receiptAllocationsTable.receiptVoucherId,v.id),eq(receiptAllocationsTable.rentChargeId,charge.id)));
 if(old)await tx.update(receiptAllocationsTable).set({amountILS:money(cents(old.amountILS)+a.settlementCents)}).where(eq(receiptAllocationsTable.id,old.id));
 else await tx.insert(receiptAllocationsTable).values({receiptVoucherId:v.id,rentChargeId:charge.id,amountILS:money(a.settlementCents)});
 const next=totals.settledCents+a.settlementCents;
 await tx.update(rentChargesTable).set({allocatedILS:money(next),status:next===row.amountILSCents?"settled":"open"}).where(eq(rentChargesTable.id,charge.id));
 await logAction(user,"UPDATE","foreign_credit_application",v.id,JSON.stringify({contractId:c.id,receiptVoucherId:v.id,installmentId:row.id,chargeId:charge.id,amountCents:input.amountCents,bookedCents:booked,settlementCents:a.settlementCents,date:input.date,requestKey:input.requestKey,request}),tx);
 return {alreadyApplied:false,receiptVoucherId:v.id,availableCents:e.available-input.amountCents};
}
async function releaseForeignCredit(tx:Tx,v:Voucher,c:Contract,input:Release,user:JwtPayload){
 const e=await foreignEvidence(tx,v,c),request=JSON.stringify({contractId:c.id,...input});
 const duplicate=e.apps.find(a=>a.release?.requestKey===input.requestKey);
 if(duplicate){if(duplicate.release?.request!==request)throw conflict("معرف الطلب مستخدم لعملية مختلفة");return {alreadyReleased:true,receiptVoucherId:v.id};}
 const a=e.active.find(a=>a.id===input.applicationId);
 if(!a||!e.s||e.available!==input.expectedAvailableCents||input.date<a.date)throw conflict("التخصيص غير قائم أو الرصيد تغير");
 const plan=await approvedPaymentSchedule(tx,c);
 if(!plan||plan.plan.revision!==input.expectedActiveRevision)throw conflict("تغير الإصدار المعتمد");
 const [charge]=await tx.select().from(rentChargesTable).where(and(eq(rentChargesTable.id,a.chargeId),eq(rentChargesTable.contractId,c.id),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).for("update");
 const row=plan.installments.find(r=>r.id===charge?.paymentInstallmentId||(r.carriedInstallmentId!=null&&r.carriedInstallmentId===charge?.paymentInstallmentId)||r.carriedChargeId===charge?.id);
 if(!charge||!row||charge.tenantId!==c.tenantId||charge.paymentInstallmentId==null||cents(charge.amountILS)!==row.amountILSCents||charge.dueDate!==row.dueDate)throw conflict("الاستحقاق الحالي غير مطابق");
 if((await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,charge.id))).length)throw conflict("استحقاق معدل يحتاج مراجعة");
 const totals=await scopedAllocationTotals(tx,charge,c,charge.paymentInstallmentId);
 const [allocation]=await tx.select().from(receiptAllocationsTable).where(and(eq(receiptAllocationsTable.receiptVoucherId,v.id),eq(receiptAllocationsTable.rentChargeId,charge.id)));
 if(!allocation||cents(allocation.amountILS)<a.settlementCents||totals.directMinor<a.amountCents||totals.settledCents<a.settlementCents)throw conflict("قيمة التخصيص غير مطابقة");
 await resolvePeriodForDate(tx,input.date);
 const fx=a.bookedCents-a.settlementCents;
 if(fx!==0){
  const key=foreignCreditKey(v.id,a.requestKey);
  const legs=await tx.select().from(financialMovementsTable).where(or(eq(financialMovementsTable.idempotencyKey,key+":0"),eq(financialMovementsTable.idempotencyKey,key+":1")));
  if(legs.length!==2)throw conflict("قيد فرق العملة غير مطابق");
  for(const m of legs)await reverseMovement(tx,m.id,{actualCreditReleaseDate:input.date,createdBy:user.userId,reason:input.reason});
  await tx.update(tenantsTable).set({balance:sql`${tenantsTable.balance}+${fx/100}`}).where(eq(tenantsTable.id,c.tenantId));
 }
 await tx.update(receiptContractSettlementsTable).set(foreignProjection(e,-a.amountCents,-a.bookedCents,-a.settlementCents)).where(eq(receiptContractSettlementsTable.receiptVoucherId,v.id));
 const left=cents(allocation.amountILS)-a.settlementCents;
 if(left===0)await tx.delete(receiptAllocationsTable).where(eq(receiptAllocationsTable.id,allocation.id));
 else await tx.update(receiptAllocationsTable).set({amountILS:money(left)}).where(eq(receiptAllocationsTable.id,allocation.id));
 await tx.update(rentChargesTable).set({allocatedILS:money(totals.settledCents-a.settlementCents),status:"open"}).where(eq(rentChargesTable.id,charge.id));
 await logAction(user,"UPDATE","foreign_credit_release",v.id,JSON.stringify({contractId:c.id,receiptVoucherId:v.id,applicationId:a.id,chargeId:charge.id,date:input.date,requestKey:input.requestKey,request}),tx);
 return {alreadyReleased:false,receiptVoucherId:v.id,availableCents:e.available+a.amountCents};
}

/** Reserve a proven historical receipt for explicit allocation BEFORE issuing
 * charges. No ledger reclassification until an actual allocation is made. */
export async function reserveScopedCredit(contractId:number,input:{receiptVoucherId:number;expectedAvailableCents:number;date:string;reason:string;requestKey:string},user:JwtPayload){
 return db.transaction(async tx=>{
  const [v]=await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id,input.receiptVoucherId)).for("update");
  if(!v||v.tenantId==null)throw fail(404,"سند الرصيد غير موجود");
  await lockTenantReceivables(tx,v.tenantId);
  const [c]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId)).for("update");
  if(!c||c.tenantId!==v.tenantId||c.status!=="active")throw conflict("العقد غير مطابق");
  const details=JSON.stringify({contractId,...input});
  const events=await tx.select().from(auditLogTable).where(and(eq(auditLogTable.entityType,"receipt_credit_reservation"),eq(auditLogTable.entityId,v.id)));
  for(const event of events){let d;try{d=JSON.parse(event.details??"");}catch{throw conflict("سجل الحجز غير قابل للتدقيق");}if(d.requestKey===input.requestKey){if(event.details!==details)throw conflict("معرف الطلب مستخدم لعملية مختلفة");return {alreadyReserved:true,receiptVoucherId:v.id};}}
  const e=c.currency==="ILS"?await creditEvidence(tx,v,c):await foreignEvidence(tx,v,c);
  if(e.s||e.applied!==0||e.available!==input.expectedAvailableCents||e.available<=0||input.date<v.date)throw conflict("الرصيد تغير أو له تخصيص أو حجز قائم");
  await resolvePeriodForDate(tx,input.date);
  if(v.contractId==null){await resolvePeriodForDate(tx,v.date);await tx.update(receiptVouchersTable).set({contractId:c.id}).where(eq(receiptVouchersTable.id,v.id));}
  await tx.insert(receiptContractSettlementsTable).values({receiptVoucherId:v.id,contractId:c.id,contractCurrency:c.currency,effectiveDate:v.date,appliedReceiptAmount:"0",settledContractAmount:"0",bookedAppliedILS:"0",settlementILS:"0",unallocatedReceiptAmount:v.amount,unallocatedBookedILS:v.amountILS,createdBy:user.userId});
  await logAction(user,"UPDATE","receipt_credit_reservation",v.id,details,tx);
  return {alreadyReserved:false,receiptVoucherId:v.id};
 });
}
