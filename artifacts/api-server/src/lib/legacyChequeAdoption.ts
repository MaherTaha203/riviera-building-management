import {createHash} from "node:crypto";
import {db,chequesTable,receiptVouchersTable,contractsTable,receiptAllocationsTable,receiptContractSettlementsTable,installmentChequeLinksTable,financialMovementsTable,chequeCollectionAttemptsTable,rentChargesTable,chargeAdjustmentsTable,tenantsTable,auditLogTable} from "@workspace/db";
import {and,eq,ne,or,sql} from "drizzle-orm";
import {lockTenantReceivables,approvedPaymentSchedule,generateChargesForContract} from "./receivables";
import {syncManualInstallmentLedger} from "./chargeLedger";
import {canonicalInstallmentId} from "./paymentPlanLinks";
import {scopedAllocationTotals,reservedChequeMinor,chequeContractMinor} from "./scopedAllocationTotals";
import {settlementAmounts} from "./settlementAmounts";
import {paymentAmountCents as cents} from "./paymentPlan";
import {resolveBankAccountId,requireSystemAccountId,SYSTEM_ACCOUNTS} from "./accounts";
import {postJournalEntry,resolvePeriodForDate} from "./ledger";
import {logAction} from "./audit";
import type {JwtPayload} from "./auth";
const conflict=(message:string)=>Object.assign(new Error(message),{status:409,expose:true});
const money=(n:number)=>(n/100).toFixed(2);
type Input={chequeId:number;receiptVoucherId:number;installmentId:number;expectedActiveRevision:number;bankAccountId:number;actualBookedCents:number;collectionDate:string;agreedContractCents:number|null;reason:string;reviewToken?:string};
/** Adopt a previously collected, unallocated cheque. The original bank and AR
 * legs are evidence, never replayed. Only the exact FX difference is posted. */
export async function reviewLegacyClearedCheque(contractId:number,input:Input,user:JwtPayload,apply=false){
 return db.transaction(async tx=>{
  const [v]=await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id,input.receiptVoucherId)).for("update");
  const [ch]=await tx.select().from(chequesTable).where(eq(chequesTable.id,input.chequeId)).for("update");
  if(!v||!ch||v.tenantId==null||ch.tenantId!==v.tenantId||ch.receiptVoucherId!==v.id||ch.type!=="incoming"||v.paymentMethod!=="cheque")throw conflict("هوية الشيك والسند غير مطابقة");
  await lockTenantReceivables(tx,v.tenantId);
  const [c]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId)).for("update");
  if(!c||c.status!=="active"||c.tenantId!==v.tenantId||(v.contractId!=null&&v.contractId!==c.id))throw conflict("العقد غير مطابق");
  const {reviewToken,...request}=input;
  const identity=JSON.stringify({contractId,...request});
  const [existing]=await tx.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,ch.id));
  if(existing){
   const audits=await tx.select().from(auditLogTable).where(and(eq(auditLogTable.entityType,"legacy_cheque_adoption"),eq(auditLogTable.entityId,ch.id)));
   const matched=audits.some(a=>{try{const d=JSON.parse(a.details??"");return d.identity===identity&&d.reviewToken===reviewToken;}catch{return false;}});
   if(apply&&matched)return {alreadyAdopted:true,chequeId:ch.id};
   throw conflict("الشيك مرتبط مسبقاً");
  }
  if(ch.status!=="cleared"||ch.bankAccountId!==input.bankAccountId||v.currency!==ch.currency||cents(v.amount)!==cents(ch.amount)||cents(v.amountILS)!==cents(ch.amountILS)||Number(v.exchangeRate)!==Number(ch.exchangeRate)||input.collectionDate<ch.chequeDate||input.collectionDate<ch.dueDate)throw conflict("بيانات التحصيل الأصلية غير مطابقة");
  if(ch.currency==="ILS"&&input.actualBookedCents!==cents(ch.amount))throw conflict("المبلغ الفعلي للشيك بالشيكل غير مطابق");
  const plan=await approvedPaymentSchedule(tx,c),row=plan?.installments.find(x=>x.id===input.installmentId);
  if(!row||plan?.plan.revision!==input.expectedActiveRevision)throw conflict("الدفعة المعتمدة غير مطابقة");
  const stableId=await canonicalInstallmentId(tx,c.id,row);
  let [charge]=await tx.select().from(rentChargesTable).where(and(eq(rentChargesTable.contractId,c.id),eq(rentChargesTable.paymentInstallmentId,stableId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).for("update");
  if(charge&&(charge.tenantId!==c.tenantId||charge.dueDate!==row.dueDate||cents(charge.amountILS)!==row.amountILSCents))throw conflict("الاستحقاق غير مطابق");
  if(charge&&(await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,charge.id))).length)throw conflict("الاستحقاق معدل");
  if(!charge&&(row.carriedChargeId!=null||row.dueDate>input.collectionDate||plan.installments.filter(x=>x.dueDate===row.dueDate&&x.carriedChargeId==null).length!==1))throw conflict("الإصدار التاريخي يتطلب دفعة وحيدة مستحقة في التاريخ المحدد");
  if((await tx.select({id:receiptAllocationsTable.id}).from(receiptAllocationsTable).where(eq(receiptAllocationsTable.receiptVoucherId,v.id))).length||(await tx.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,v.id))).length||(await tx.select().from(chequeCollectionAttemptsTable).where(eq(chequeCollectionAttemptsTable.chequeId,ch.id))).length)throw conflict("توجد تسوية أو محاولات سابقة");
  const movements=await tx.select().from(financialMovementsTable).where(or(and(eq(financialMovementsTable.sourceType,"cheque"),eq(financialMovementsTable.sourceId,ch.id)),and(eq(financialMovementsTable.sourceType,"receipt"),eq(financialMovementsTable.sourceId,v.id)))).orderBy(financialMovementsTable.id);
  const bank=await resolveBankAccountId(tx,input.bankAccountId),ar=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE);
  if(bank==null||movements.length!==2||movements[0].entryId==null||movements[0].entryId!==movements[1].entryId||movements.some(m=>m.sourceType!=="cheque"||m.reversesId!=null||m.status!=="posted"||m.txnDate!==input.collectionDate||m.relatedPartyType!=="tenant"||m.relatedPartyId!==c.tenantId||cents(m.amountILS)!==input.actualBookedCents)||!movements.some(m=>m.accountId===bank&&m.direction==="credit")||!movements.some(m=>m.accountId===ar&&m.direction==="debit"))throw conflict("لا يوجد قيد تحصيل أصلي مطابق للحساب والتاريخ والمبلغ");
  const agreedContractAmount=input.agreedContractCents==null?null:money(input.agreedContractCents);
  const nominal=chequeContractMinor({...ch,agreedContractAmount},c.currency);
  const totals=charge?await scopedAllocationTotals(tx,charge,c,stableId):{directMinor:0,settledMinor:0,settledCents:0},reserved=await reservedChequeMinor(tx,stableId,c.currency);
  if(reserved+BigInt(totals.directMinor)+BigInt(nominal)>BigInt(row.amountCents))throw conflict("المبلغ يتجاوز الدفعة المتاحة");
  const a=settlementAmounts({installmentMinor:row.amountCents,installmentCents:row.amountILSCents,settledMinor:totals.settledMinor,settledCents:totals.settledCents,receiptMinor:nominal,bookedCents:input.actualBookedCents});
  if(a.unallocatedMinor!==0||a.settlementCents<=0)throw conflict("قيمة الشيك تتجاوز الدفعة");
  const token=createHash("sha256").update(JSON.stringify({identity,receipt:v,cheque:ch,plan:plan.plan,row,slices:plan.slices.filter(x=>x.installmentId===row.id),charge:charge??null,movements,totals,reserved:String(reserved),settlement:a})).digest("hex");
  const result={reviewToken:token,chequeId:ch.id,receiptVoucherId:v.id,chargeId:charge?.id??null,willIssueCharge:!charge,collectionDate:input.collectionDate,bookedCents:input.actualBookedCents,settlementCents:a.settlementCents,fxCents:a.fxCents,moneyLocationDeltaCents:0};
  if(!apply)return result;
  if(reviewToken!==token)throw conflict("تغيرت البيانات؛ أعد المعاينة");
  await resolvePeriodForDate(tx,input.collectionDate);
  if(!charge){
   const generated=await generateChargesForContract(tx,c,row.dueDate,user.userId,row.dueDate);
   if(generated.length!==1||generated[0].paymentInstallmentId!==stableId)throw conflict("تغير الاستحقاق أثناء المراجعة");
   charge=generated[0];
   await syncManualInstallmentLedger(tx,{chargeId:charge.id,tenantId:c.tenantId,amountILS:charge.amountILS,txnDate:charge.dueDate,status:charge.status,kind:charge.kind,createdBy:user.userId},plan.slices.filter(x=>x.installmentId===row.id));
  }
  if(v.contractId==null){await resolvePeriodForDate(tx,v.date);await tx.update(receiptVouchersTable).set({contractId:c.id}).where(eq(receiptVouchersTable.id,v.id));}
  if(a.fxCents!==0){
   const fx=await requireSystemAccountId(tx,a.fxCents>0?SYSTEM_ACCOUNTS.FX_GAIN:SYSTEM_ACCOUNTS.FX_LOSS),party={relatedPartyType:"tenant",relatedPartyId:c.tenantId,reference:"historical cheque adoption",reason:input.reason};
   await postJournalEntry(tx,[{accountId:ar,direction:a.fxCents>0?"credit":"debit",amountILS:Math.abs(a.fxCents)/100,...party},{accountId:fx,direction:a.fxCents>0?"debit":"credit",amountILS:Math.abs(a.fxCents)/100,...party}],{sourceType:"cheque",sourceId:ch.id,txnDate:input.collectionDate,createdBy:user.userId,idempotencyKey:"legacy-cheque-fx:"+ch.id});
   await tx.update(tenantsTable).set({balance:sql`${tenantsTable.balance}-${a.fxCents/100}`}).where(eq(tenantsTable.id,c.tenantId));
  }
  await tx.insert(installmentChequeLinksTable).values({chequeId:ch.id,paymentInstallmentId:stableId,agreedContractAmount,createdBy:user.userId});
  await tx.insert(receiptContractSettlementsTable).values({receiptVoucherId:v.id,contractId:c.id,contractCurrency:c.currency,effectiveDate:input.collectionDate,appliedReceiptAmount:v.amount,settledContractAmount:money(nominal),unallocatedReceiptAmount:"0",bookedAppliedILS:money(input.actualBookedCents),settlementILS:money(a.settlementCents),unallocatedBookedILS:"0",createdBy:user.userId});
  await tx.insert(receiptAllocationsTable).values({receiptVoucherId:v.id,rentChargeId:charge.id,amountILS:money(a.settlementCents)});
  const next=totals.settledCents+a.settlementCents;
  await tx.update(rentChargesTable).set({allocatedILS:money(next),status:next===row.amountILSCents?"settled":"open"}).where(eq(rentChargesTable.id,charge.id));
  // Record only the historical event actually evidenced by the ledger, never invent presentation.
  await tx.insert(chequeCollectionAttemptsTable).values({chequeId:ch.id,attemptNumber:1,eventType:"cleared",eventDate:input.collectionDate,originalDueDate:ch.dueDate,requestKey:"historical-adoption",reason:"تحصيل تاريخي مثبت: "+input.reason,bankAccountId:input.bankAccountId,actualBookedILS:money(input.actualBookedCents),createdBy:user.userId});
  await logAction(user,"UPDATE","legacy_cheque_adoption",ch.id,JSON.stringify({identity,reviewToken:token,originalMovementIds:movements.map(m=>m.id),...result,chargeId:charge.id}),tx);
  return {...result,chargeId:charge.id,alreadyAdopted:false};
 });
}
