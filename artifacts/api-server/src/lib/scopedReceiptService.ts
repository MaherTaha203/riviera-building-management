import {canonicalInstallmentId} from "./paymentPlanLinks";
import {createHash} from "node:crypto";
import {db,contractsTable,tenantsTable,rentChargesTable,receiptVouchersTable,receiptAllocationsTable,receiptContractSettlementsTable,financialMovementsTable,chargeAdjustmentsTable,bankAccountsTable} from "@workspace/db";
import {and,eq,ne,sql} from "drizzle-orm";
import {approvedPaymentSchedule,lockTenantReceivables} from "./receivables";
import {scopedAllocationTotals,reservedChequeMinor} from "./scopedAllocationTotals";
import {paymentAmountCents as cents} from "./paymentPlan";
import {settlementAmounts} from "./settlementAmounts";
import {generateReceiptVoucherNumber} from "./vouchers";
import {resolveBankAccountId,resolveCashAccountId,requireSystemAccountId,SYSTEM_ACCOUNTS} from "./accounts";
import {postJournalEntry,reverseMovement,type JournalLeg} from "./ledger";
import {applyBankDelta} from "./bank";
import {logAction} from "./audit";
import type {JwtPayload} from "./auth";
const fail=(status:number,message:string)=>Object.assign(new Error(message),{status,expose:true});
const conflict=(message:string)=>fail(409,message);
const money=(v:number)=>(v/100).toFixed(2);
export type DirectReceiptInput={installmentId:number;expectedActiveRevision:number;date:string;currency:string;nominalCents:number;bookedCents:number;method:"cash"|"bank_transfer";bankAccountId:number|null;requestKey:string;reason:string};
export async function createScopedReceipt(contractId:number,input:DirectReceiptInput,user:JwtPayload){
 return db.transaction(async tx=>{
  // Match ordinary receipt creation lock order, including voucher sequence.
  const voucherNumber=await generateReceiptVoucherNumber(tx);
  const [initial]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId));
  if(!initial)throw fail(404,"العقد غير موجود");
  await lockTenantReceivables(tx,initial.tenantId);
  const [contract]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId)).for("update");
  if(!contract||contract.tenantId!==initial.tenantId)throw conflict("تغير العقد");
  const key="scoped-receipt:"+contractId+":"+createHash("sha256").update(input.requestKey).digest("hex");
  const fingerprint=createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const [previous]=await tx.select().from(financialMovementsTable).where(eq(financialMovementsTable.idempotencyKey,key+":0"));
  if(previous){
    if(previous.sourceType!=="receipt"||previous.sourceId==null||previous.reference!==fingerprint)throw conflict("معرف الطلب مستخدم لعملية مختلفة");
    const [v]=await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id,previous.sourceId));
    const [s]=await tx.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,previous.sourceId));
    if(!v||!s||v.contractId!==contractId)throw conflict("سند سابق يحتاج تدقيق");
    return {created:false,receiptVoucherId:v.id,settlement:s};
  }
  if(contract.status!=="active"||contract.currency!==input.currency)throw conflict("العقد غير نشط أو عملة الدفع مختلفة");
  const schedule=await approvedPaymentSchedule(tx,contract);
  const installment=schedule?.installments.find(x=>x.id===input.installmentId);
  if(!installment||schedule?.plan.revision!==input.expectedActiveRevision)throw conflict("الدفعة أو الإصدار المعتمد تغير");
  const stableId=await canonicalInstallmentId(tx,contractId,installment);
  const [charge]=await tx.select().from(rentChargesTable).where(and(eq(rentChargesTable.contractId,contractId),eq(rentChargesTable.paymentInstallmentId,stableId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).for("update");
  if(!charge||charge.tenantId!==contract.tenantId||charge.dueDate!==installment.dueDate||cents(charge.amountILS)!==installment.amountILSCents||charge.dueDate>input.date)throw conflict("أصدر الاستحقاق المطابق قبل تسجيل الدفعة");
  if((await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,charge.id)).limit(1)).length)throw conflict("استحقاق معدل يحتاج مراجعة");
  const {settledMinor,settledCents,directMinor}=await scopedAllocationTotals(tx,charge,contract,stableId);
  const reserved=await reservedChequeMinor(tx,stableId,contract.currency);
  if(reserved+BigInt(directMinor)+BigInt(input.nominalCents)>BigInt(installment.amountCents))throw conflict("المبلغ يتجاوز الدفعة المتاحة بعد حجز الشيكات المرتبطة");
  const a=settlementAmounts({installmentMinor:installment.amountCents,installmentCents:installment.amountILSCents,settledMinor,settledCents,receiptMinor:input.nominalCents,bookedCents:input.bookedCents});
  if(a.unallocatedMinor!==0||a.settlementCents<=0)throw conflict("الرصيد الدائن يحتاج إجراء منفصلاً");
  if(input.currency==="ILS"&&input.nominalCents!==input.bookedCents)throw fail(400,"المبلغ بالشيكل لا يقبل فرق صرف");
  const rate=(input.bookedCents/input.nominalCents).toFixed(4);
  if(Number(rate)<=0||Number(rate)>=1_000_000||Math.abs(Math.round(input.nominalCents*Number(rate))-input.bookedCents)>1)throw fail(400,"سعر الصرف لا يمكن تمثيله بدقة السند؛ راجع المبلغ");
  if(input.method==="bank_transfer"&&!(await tx.select({id:bankAccountsTable.id}).from(bankAccountsTable).where(eq(bankAccountsTable.id,input.bankAccountId!))).length)throw fail(400,"الحساب البنكي غير موجود");
  const moneyId=input.method==="cash"?await resolveCashAccountId(tx):await resolveBankAccountId(tx,input.bankAccountId!);
  if(moneyId==null)throw conflict("حساب التحصيل غير متاح");
  const ar=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE);
  const [tenant]=await tx.select().from(tenantsTable).where(eq(tenantsTable.id,contract.tenantId));
  if(!tenant)throw conflict("المستأجر غير موجود");
  const previousBalance=Number(tenant.balance),nextBalance=previousBalance+a.receivableCents/100;
  const [receipt]=await tx.insert(receiptVouchersTable).values({voucherNumber,date:input.date,payerName:tenant.name,tenantId:tenant.id,contractId,amount:money(input.nominalCents),currency:input.currency,exchangeRate:rate,amountILS:money(input.bookedCents),paymentMethod:input.method,bankAccountId:input.bankAccountId,previousBalance:previousBalance.toFixed(2),newBalance:nextBalance.toFixed(2),notes:input.reason}).returning();
  const party={relatedPartyType:"tenant",relatedPartyId:tenant.id,reference:fingerprint,reason:input.reason};
  const legs:JournalLeg[]=[{accountId:moneyId,direction:"credit",amountILS:input.bookedCents/100,...party},{accountId:ar,direction:"debit",amountILS:a.receivableCents/100,...party}];
  if(a.fxCents!==0)legs.push({accountId:await requireSystemAccountId(tx,a.fxCents>0?SYSTEM_ACCOUNTS.FX_GAIN:SYSTEM_ACCOUNTS.FX_LOSS),direction:a.fxCents>0?"debit":"credit",amountILS:Math.abs(a.fxCents)/100,...party});
  await postJournalEntry(tx,legs,{sourceType:"receipt",sourceId:receipt.id,txnDate:input.date,createdBy:user.userId,idempotencyKey:key});
  const [settlement]=await tx.insert(receiptContractSettlementsTable).values({receiptVoucherId:receipt.id,contractId,contractCurrency:input.currency,effectiveDate:input.date,appliedReceiptAmount:money(a.appliedMinor),unallocatedReceiptAmount:"0",settledContractAmount:money(a.appliedMinor),bookedAppliedILS:money(a.bookedAppliedCents),settlementILS:money(a.settlementCents),unallocatedBookedILS:"0",createdBy:user.userId}).returning();
  await tx.insert(receiptAllocationsTable).values({receiptVoucherId:receipt.id,rentChargeId:charge.id,amountILS:money(a.settlementCents)});
  const next=settledCents+a.settlementCents;
  await tx.update(rentChargesTable).set({allocatedILS:money(next),status:next===installment.amountILSCents?"settled":"open"}).where(eq(rentChargesTable.id,charge.id));
  if(input.method==="bank_transfer")await applyBankDelta(tx,{bankAccountId:input.bankAccountId},input.bookedCents/100);
  await tx.update(tenantsTable).set({balance:sql`${tenantsTable.balance}+${a.receivableCents/100}`}).where(eq(tenantsTable.id,tenant.id));
  await logAction(user,"CREATE","receipt_voucher",receipt.id,JSON.stringify({operation:"scoped_receipt",contractId,installmentId:installment.id,requestKey:input.requestKey,reason:input.reason,settlement:a}),tx);
  return {created:true,receiptVoucherId:receipt.id,settlement};
 });
}

/** Reverse an actual scoped receipt without deleting its accounting history. */
export async function reverseScopedReceipt(id:number,input:{date:string;requestKey:string;reason:string;expectedBookedCents:number;expectedSettlementCents:number},user:JwtPayload){
 return db.transaction(async tx=>{
  const [v]=await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id,id)).for("update");
  if(!v)throw fail(404,"سند القبض غير موجود");
  if(v.tenantId==null||v.contractId==null||!["cash","bank_transfer"].includes(v.paymentMethod))throw conflict("هذا السند ليس قبضاً مباشراً مخصصاً");
  await lockTenantReceivables(tx,v.tenantId);
  const [s]=await tx.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,id));
  if(!s||s.contractId!==v.contractId||cents(s.unallocatedBookedILS)!==0||cents(s.bookedAppliedILS)!==input.expectedBookedCents||cents(s.settlementILS)!==input.expectedSettlementCents||input.date<s.effectiveDate)throw conflict("التسوية أو التاريخ تغير؛ راجع السند");
  const movements=await tx.select().from(financialMovementsTable).where(and(eq(financialMovementsTable.sourceType,"receipt"),eq(financialMovementsTable.sourceId,id)));
  const originals=movements.filter(m=>m.reversesId==null),reversals=movements.filter(m=>m.reversesId!=null);
  const marker="scoped-void:"+createHash("sha256").update(JSON.stringify(input)).digest("hex")+":"+input.reason;
  if(reversals.length){
   if(originals.length===reversals.length&&originals.every(o=>reversals.filter(r=>r.reversesId===o.id&&r.reason===marker&&r.txnDate===input.date).length===1))return {alreadyReversed:true,receiptVoucherId:id};
   throw conflict("السند معكوس سابقاً أو يحتاج تدقيقاً");
  }
  const alloc=await tx.select().from(receiptAllocationsTable).where(eq(receiptAllocationsTable.receiptVoucherId,id));
  if(alloc.length!==1||cents(alloc[0].amountILS)!==input.expectedSettlementCents)throw conflict("التخصيص الأصلي غير مطابق");
  const [charge]=await tx.select().from(rentChargesTable).where(eq(rentChargesTable.id,alloc[0].rentChargeId)).for("update");
  if(!charge||charge.contractId!==v.contractId||charge.tenantId!==v.tenantId||charge.status==="cancelled"||cents(charge.allocatedILS)<input.expectedSettlementCents)throw conflict("الاستحقاق الأصلي غير مطابق");
  const moneyId=v.paymentMethod==="cash"?await resolveCashAccountId(tx):v.bankAccountId==null?null:await resolveBankAccountId(tx,v.bankAccountId);
  const ar=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE);
  const fx=input.expectedBookedCents-input.expectedSettlementCents,fxId=fx===0?null:await requireSystemAccountId(tx,fx>0?SYSTEM_ACCOUNTS.FX_GAIN:SYSTEM_ACCOUNTS.FX_LOSS);
  const net=(account:number|null)=>originals.filter(m=>m.accountId===account).reduce((n,m)=>n+(m.direction==="credit"?1:-1)*cents(m.amountILS),0);
  if(moneyId==null||originals.length!==(fx===0?2:3)||new Set(originals.map(m=>m.entryId)).size!==1||originals.some(m=>m.txnDate!==s.effectiveDate||m.relatedPartyType!=="tenant"||m.relatedPartyId!==v.tenantId||!m.idempotencyKey?.startsWith("scoped-receipt:"))||net(moneyId)!==input.expectedBookedCents||net(ar)!==-input.expectedSettlementCents||(fx!==0&&net(fxId)!==-fx))throw conflict("قيد السند الأصلي غير مطابق");
  for(const m of originals)await reverseMovement(tx,m.id,{actualReceiptCorrectionDate:input.date,reason:marker,createdBy:user.userId});
  await tx.delete(receiptAllocationsTable).where(eq(receiptAllocationsTable.id,alloc[0].id));
  await tx.update(rentChargesTable).set({allocatedILS:money(cents(charge.allocatedILS)-input.expectedSettlementCents),status:"open"}).where(eq(rentChargesTable.id,charge.id));
  if(v.paymentMethod==="bank_transfer")await applyBankDelta(tx,{bankAccountId:v.bankAccountId},-input.expectedBookedCents/100);
  await tx.update(tenantsTable).set({balance:sql`${tenantsTable.balance}-${input.expectedSettlementCents/100}`}).where(eq(tenantsTable.id,v.tenantId));
  await logAction(user,"UPDATE","receipt_voucher",id,JSON.stringify({operation:"scoped_receipt_reversal",...input,chargeId:charge.id}),tx);
  return {alreadyReversed:false,receiptVoucherId:id};
 });
}
