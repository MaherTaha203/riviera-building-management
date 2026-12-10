import { db, chequesTable, receiptVouchersTable, installmentChequeLinksTable, chequeCollectionAttemptsTable, bankAccountsTable, receiptContractSettlementsTable,receiptAllocationsTable,financialMovementsTable } from "@workspace/db";
import { eq, asc, and, sql } from "drizzle-orm";
import { lockTenantReceivables } from "./receivables";
import { paymentAmountCents } from "./paymentPlan";
import { reviewChequeRetry, type AttemptEvent, type AttemptEventType } from "./chequeRetryPolicy";
import { collectLinkedCheque, reverseLinkedCheque } from "./linkedChequeSettlement";
import { logAction } from "./audit";
import type { JwtPayload } from "./auth";
const conflict=(message:string)=>Object.assign(new Error(message),{status:409,expose:true});
export async function collectionEvents(chequeId:number){
  const [link]=await db.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,chequeId));
  if(!link)return {linked:false,events:[]};
  const events=await db.select().from(chequeCollectionAttemptsTable).where(eq(chequeCollectionAttemptsTable.chequeId,chequeId)).orderBy(asc(chequeCollectionAttemptsTable.id));
  const [c]=await db.select({receiptId:chequesTable.receiptVoucherId}).from(chequesTable).where(eq(chequesTable.id,chequeId));
  const [settlement]=c?.receiptId==null?[]:await db.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,c.receiptId));
  return {linked:true,installmentId:link.paymentInstallmentId,events,settlement:settlement??null};
}
export async function recordCollectionEvent(chequeId:number,event:AttemptEvent,user:JwtPayload){
  return db.transaction(async tx=>{
    const [initial]=await tx.select({receiptId:chequesTable.receiptVoucherId}).from(chequesTable).where(eq(chequesTable.id,chequeId));
    if(!initial)throw Object.assign(new Error("الشيك غير موجود"),{status:404,expose:true});
    if(initial.receiptId==null)throw conflict("اربط الشيك بسنده ودفعة العقد أولاً");
    const [receipt]=await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id,initial.receiptId)).for("update");
    const [cheque]=await tx.select().from(chequesTable).where(eq(chequesTable.id,chequeId)).for("update");
    if(!receipt||!cheque||cheque.receiptVoucherId!==receipt.id||cheque.tenantId==null||receipt.tenantId!==cheque.tenantId||receipt.contractId==null||receipt.paymentMethod!=="cheque"||cheque.type!=="incoming")throw conflict("هوية السند أو الشيك تغيرت");
    await lockTenantReceivables(tx,cheque.tenantId);
    const [link]=await tx.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,chequeId));
    if(!link)throw conflict("اربط الشيك بالدفعة المعتمدة أولاً");
    const rows=await tx.select().from(chequeCollectionAttemptsTable).where(eq(chequeCollectionAttemptsTable.chequeId,chequeId)).orderBy(asc(chequeCollectionAttemptsTable.id));
    if(rows.some(r=>r.originalDueDate!==cheque.dueDate))throw conflict("تاريخ الاستحقاق الأصلي تغير؛ يلزم مراجعة");
    if(!["pending","bounced","cleared","cancelled"].includes(cheque.status))throw conflict("حالة الشيك غير مدعومة");
    let result;
    try{
      result=reviewChequeRetry({status:cheque.status as "pending"|"bounced"|"cleared"|"cancelled",originalDueDate:cheque.dueDate,history:rows.map(r=>({...r,eventType:r.eventType as AttemptEventType,actualBookedCents:r.actualBookedILS==null?null:paymentAmountCents(r.actualBookedILS)})),event,today:new Date().toISOString().slice(0,10),linkedIncoming:true});
    }catch(e){throw conflict("الإجراء أو التاريخ غير متوافق مع سجل المحاولات: "+(e instanceof Error?e.message:""));}
    if(result.duplicate)return {duplicate:true,status:cheque.status};
    if(event.bankAccountId!=null){
      const [bank]=await tx.select({id:bankAccountsTable.id}).from(bankAccountsTable).where(eq(bankAccountsTable.id,event.bankAccountId));
      if(!bank)throw conflict("الحساب البنكي غير موجود");
    }
    if(event.eventType==="retired"){
      if(event.eventDate<cheque.chequeDate||
        (await tx.select({id:receiptContractSettlementsTable.receiptVoucherId}).from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,receipt.id))).length||
        (await tx.select({id:receiptAllocationsTable.id}).from(receiptAllocationsTable).where(eq(receiptAllocationsTable.receiptVoucherId,receipt.id))).length||
        (await tx.select({id:financialMovementsTable.id}).from(financialMovementsTable).where(and(eq(financialMovementsTable.sourceType,"cheque"),eq(financialMovementsTable.sourceId,cheque.id),sql`"financial_movements"."reverses_id" is null and not exists(select 1 from financial_movements r where r.reverses_id="financial_movements"."id")`))).length)throw conflict("الشيك له أثر مالي قائم؛ يلزم عكسه ومراجعته قبل الإلغاء النهائي");
    }
    let settlement=null;
    if(result.ledgerEffect==="collect")settlement=await collectLinkedCheque(tx,cheque,receipt,event.bankAccountId!,event.eventDate,user.userId,event.requestKey,event.actualBookedCents!);
    if(result.ledgerEffect==="reverse")settlement=await reverseLinkedCheque(tx,cheque,receipt,event.bankAccountId!,event.eventDate,user.userId);
    await tx.insert(chequeCollectionAttemptsTable).values({chequeId,attemptNumber:event.attemptNumber,eventType:event.eventType,eventDate:event.eventDate,originalDueDate:cheque.dueDate,requestKey:event.requestKey,reason:event.reason,bankAccountId:event.bankAccountId??null,actualBookedILS:event.actualBookedCents==null?null:(event.actualBookedCents/100).toFixed(2),createdBy:user.userId});
    await tx.update(chequesTable).set({status:result.status,...(event.eventType==="presented"?{bankAccountId:event.bankAccountId}: {})}).where(eq(chequesTable.id,chequeId));
    await logAction(user,"UPDATE","cheque",chequeId,JSON.stringify({operation:"collection_event",event,previousStatus:cheque.status,status:result.status,settlement}),tx);
    return {duplicate:false,status:result.status,settlement};
  });
}
