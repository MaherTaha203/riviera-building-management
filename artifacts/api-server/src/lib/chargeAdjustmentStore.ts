import { db, rentChargesTable, receiptAllocationsTable, receiptVouchersTable, chargeAdjustmentsTable, installmentChequeLinksTable, receiptContractSettlementsTable } from "@workspace/db";
import { and, eq, asc } from "drizzle-orm";
import { previewContractAdjustment, type ChargeKind, type ChargeStatus } from "./contractAdjustment";
import { paymentAmountCents } from "./paymentPlan";
import { lockTenantReceivables, reconcileTenantCredit } from "./receivables";
import { requireSystemAccountId, SYSTEM_ACCOUNTS } from "./accounts";
import { postJournalEntry, resolvePeriodForDate } from "./ledger";
import { logAction } from "./audit";
import type { JwtPayload } from "./auth";

const error = (status:number,message:string)=>Object.assign(new Error(message),{status,expose:true});
const fixed = (cents:number)=>(cents/100).toFixed(2);
export type AdjustmentInput = {requestKey:string; effectiveDate:string; reason:string; deltaCents:number; expectedAmountCents:number; expectedAllocatedCents:number};
export async function applyChargeAdjustment(chargeId:number, input:AdjustmentInput, user:JwtPayload) {
  return db.transaction(async tx=>{
    const [initial]=await tx.select().from(rentChargesTable).where(eq(rentChargesTable.id,chargeId));
    if(!initial) throw error(404,"الاستحقاق غير موجود");
    await lockTenantReceivables(tx,initial.tenantId);
    const [charge]=await tx.select().from(rentChargesTable).where(eq(rentChargesTable.id,chargeId)).for("update");
    if(!charge||charge.tenantId!==initial.tenantId) throw error(409,"تغير الاستحقاق؛ أعد التحميل");
    const [existing]=await tx.select().from(chargeAdjustmentsTable).where(and(eq(chargeAdjustmentsTable.chargeId,chargeId),eq(chargeAdjustmentsTable.requestKey,input.requestKey)));
    if(existing){
      if(Number(existing.deltaILS)!==input.deltaCents/100||existing.effectiveDate!==input.effectiveDate||existing.reason!==input.reason.trim()||existing.createdBy!==user.userId) throw error(409,"معرف الطلب مستخدم لعملية مختلفة");
      return {event:existing,alreadyApplied:true};
    }
    if(charge.paymentInstallmentId!=null&&(await tx.select({id:installmentChequeLinksTable.chequeId}).from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.paymentInstallmentId,charge.paymentInstallmentId)).limit(1)).length)throw error(409,"الدفعة مرتبطة بشيك؛ يلزم مراجعة التسوية قبل تعديل الاستحقاق");
    if((await tx.select({id:receiptContractSettlementsTable.receiptVoucherId}).from(receiptAllocationsTable).innerJoin(receiptContractSettlementsTable,eq(receiptContractSettlementsTable.receiptVoucherId,receiptAllocationsTable.receiptVoucherId)).where(eq(receiptAllocationsTable.rentChargeId,charge.id)).limit(1)).length)throw error(409,"توجد تسوية مخصصة؛ يلزم إجراء تصحيح مستقل");
    if(paymentAmountCents(charge.amountILS)!==input.expectedAmountCents||paymentAmountCents(charge.allocatedILS)!==input.expectedAllocatedCents) throw error(409,"تغير رصيد الاستحقاق؛ أعد تحميل البيانات");
    const allocations=await tx.select({id:receiptAllocationsTable.id,receiptId:receiptAllocationsTable.receiptVoucherId,receiptDate:receiptVouchersTable.date,amount:receiptAllocationsTable.amountILS}).from(receiptAllocationsTable).innerJoin(receiptVouchersTable,eq(receiptVouchersTable.id,receiptAllocationsTable.receiptVoucherId)).where(eq(receiptAllocationsTable.rentChargeId,chargeId));
    let preview;
    try{
      preview=previewContractAdjustment({contractId:charge.contractId,tenantId:charge.tenantId,effectiveDate:input.effectiveDate,today:new Date().toISOString().slice(0,10),reason:input.reason,targets:[{deltaCents:input.deltaCents,charge:{id:charge.id,contractId:charge.contractId,tenantId:charge.tenantId,dueDate:charge.dueDate,kind:charge.kind as ChargeKind,status:charge.status as ChargeStatus,amountCents:paymentAmountCents(charge.amountILS),allocatedCents:paymentAmountCents(charge.allocatedILS),allocations:allocations.map(a=>({...a,cents:paymentAmountCents(a.amount)}))}}]});
    }catch{throw error(400,"تحقق من المبلغ والتاريخ والسبب وحالة الاستحقاق؛ لا يمكن أن يصبح المبلغ سالباً أو تتجاوز التخصيصات المبلغ المسجل");}
    // Adjust on the agreed effective date; never reverse the original accrual.
    await resolvePeriodForDate(tx,input.effectiveDate);
    const row=preview.rows[0];
    const [event]=await tx.insert(chargeAdjustmentsTable).values({chargeId,requestKey:input.requestKey,effectiveDate:input.effectiveDate,deltaILS:fixed(input.deltaCents),beforeILS:fixed(row.beforeCents),afterILS:fixed(row.afterCents),reason:preview.reason,createdBy:user.userId}).returning();
    for(const release of row.releases){
      if(release.afterCents===0) await tx.delete(receiptAllocationsTable).where(eq(receiptAllocationsTable.id,release.allocationId));
      else await tx.update(receiptAllocationsTable).set({amountILS:fixed(release.afterCents)}).where(eq(receiptAllocationsTable.id,release.allocationId));
    }
    await tx.update(rentChargesTable).set({amountILS:fixed(row.afterCents),allocatedILS:fixed(row.allocatedAfterCents),status:row.statusAfter}).where(eq(rentChargesTable.id,chargeId));
    const receivable=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE);
    const income=await requireSystemAccountId(tx,charge.kind==="late_fee"?SYSTEM_ACCOUNTS.LATE_FEE_INCOME:SYSTEM_ACCOUNTS.RENT_INCOME);
    const party={relatedPartyType:"tenant",relatedPartyId:charge.tenantId,reference:"charge_adjustment #"+event.id,reason:preview.reason};
    const amountILS=Math.abs(input.deltaCents)/100;
    // Retain rent_charge source identity so ledger/subledger reconciliation
    // continues to include the original accrual plus the dated net change.
    await postJournalEntry(tx,[{accountId:receivable,direction:input.deltaCents>0?"credit":"debit",amountILS,...party},{accountId:income,direction:input.deltaCents>0?"debit":"credit",amountILS,...party}],{sourceType:"rent_charge",sourceId:chargeId,txnDate:event.effectiveDate,createdBy:user.userId,idempotencyKey:"charge-adjustment:"+event.id});
    await reconcileTenantCredit(tx,charge.tenantId);
    await logAction(user,"CREATE","charge_adjustment",event.id,JSON.stringify({chargeId,contractId:charge.contractId,tenantId:charge.tenantId,deltaILS:event.deltaILS,beforeILS:event.beforeILS,afterILS:event.afterILS,releases:row.releases,reason:preview.reason}),tx);
    return {event,alreadyApplied:false};
  });
}
export async function listChargeAdjustments(chargeId:number){
  return db.select().from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,chargeId)).orderBy(asc(chargeAdjustmentsTable.effectiveDate),asc(chargeAdjustmentsTable.id));
}
