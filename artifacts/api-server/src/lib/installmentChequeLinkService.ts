import { db, contractsTable, contractPaymentPlansTable, contractPaymentInstallmentsTable, chequesTable, receiptVouchersTable, installmentChequeLinksTable, receiptAllocationsTable, financialMovementsTable } from "@workspace/db";
import { and, eq, or } from "drizzle-orm";
import { lockTenantReceivables } from "./receivables";
import {directPaidMinor} from "./scopedAllocationTotals";
import { paymentAmountCents } from "./paymentPlan";
import { PaymentPlanError } from "./paymentPlanStore";
import { logAction } from "./audit";
import type { JwtPayload } from "./auth";

const conflict=(message:string)=>new PaymentPlanError(409,message);
type Request={chequeId:number;receiptVoucherId:number;installmentId:number;expectedActiveRevision:number;reason:string};
/** Explicit identity link only. Never post money or alter existing allocations.
 * Lock order follows voucher/cheque PATCH, then tenant and contract, so a
 * concurrent link/approval or correction cannot silently change ownership.
 * Historical financial effects require the reviewed REC-INT reconciliation.
 */
export async function linkInstallmentCheque(contractId:number,request:Request,user:JwtPayload){
  return db.transaction(async tx=>{
    const [receipt]=await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id,request.receiptVoucherId)).for("update");
    if(!receipt)throw new PaymentPlanError(404,"سند القبض غير موجود");
    const [cheque]=await tx.select().from(chequesTable).where(eq(chequesTable.id,request.chequeId)).for("update");
    if(!cheque)throw new PaymentPlanError(404,"الشيك غير موجود");
    if(cheque.receiptVoucherId!==receipt.id||cheque.paymentVoucherId!=null||cheque.type!=="incoming"||receipt.paymentMethod!=="cheque"||receipt.tenantId==null||cheque.tenantId!==receipt.tenantId)throw conflict("الشيك وسند القبض لا يتطابقان");
    await lockTenantReceivables(tx,receipt.tenantId);
    const [contract]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId)).for("update");
    if(!contract)throw new PaymentPlanError(404,"العقد غير موجود");
    if(contract.tenantId!==receipt.tenantId||contract.status!=="active"||(receipt.contractId!=null&&receipt.contractId!==contractId))throw conflict("العقد لا يطابق المستأجر أو السند");
    const [plan]=await tx.select().from(contractPaymentPlansTable).where(and(eq(contractPaymentPlansTable.contractId,contractId),eq(contractPaymentPlansTable.status,"approved")));
    if(!plan||plan.revision!==request.expectedActiveRevision)throw conflict("تغير إصدار الجدول المعتمد؛ أعد التحميل");
    const [installment]=await tx.select().from(contractPaymentInstallmentsTable).where(and(eq(contractPaymentInstallmentsTable.id,request.installmentId),eq(contractPaymentInstallmentsTable.planId,plan.id)));
    if(!installment)throw conflict("الدفعة لا تنتمي إلى الجدول المعتمد");
    const [existing]=await tx.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,cheque.id));
    if(existing){
      if(existing.paymentInstallmentId!==installment.id||receipt.contractId!==contractId)throw conflict("الشيك مرتبط مسبقاً بدفعة أخرى أو يحتاج مراجعة");
      return {created:false,chequeId:cheque.id,receiptVoucherId:receipt.id,contractId,installmentId:installment.id};
    }
    if(!["pending","bounced"].includes(cheque.status))throw conflict("الشيك المحصل أو الملغى يحتاج مراجعة محاسبية");
    if(cheque.currency!==plan.currency||receipt.currency!==cheque.currency)throw conflict("اختلاف عملة الشيك والعقد يحتاج مراجعة تسوية");
    const amount=paymentAmountCents(cheque.amount);
    if(amount<=0||amount!==paymentAmountCents(receipt.amount)||paymentAmountCents(cheque.amountILS)!==paymentAmountCents(receipt.amountILS)||Number(cheque.exchangeRate)!==Number(receipt.exchangeRate)||Number(cheque.exchangeRate)<=0)throw conflict("مبالغ الشيك والسند غير متطابقة");
    const [allocation]=await tx.select({id:receiptAllocationsTable.id}).from(receiptAllocationsTable).where(eq(receiptAllocationsTable.receiptVoucherId,receipt.id)).limit(1);
    const [posting]=await tx.select({id:financialMovementsTable.id}).from(financialMovementsTable).where(or(and(eq(financialMovementsTable.sourceType,"cheque"),eq(financialMovementsTable.sourceId,cheque.id)),and(eq(financialMovementsTable.sourceType,"receipt"),eq(financialMovementsTable.sourceId,receipt.id)))).limit(1);
    if(allocation||posting)throw conflict("توجد حركات أو تخصيصات سابقة؛ استخدم مسار المصالحة المحاسبية");
    const linked=await tx.select({amount:chequesTable.amount,currency:chequesTable.currency}).from(installmentChequeLinksTable).innerJoin(chequesTable,eq(installmentChequeLinksTable.chequeId,chequesTable.id)).where(eq(installmentChequeLinksTable.paymentInstallmentId,installment.id));
    // Reserve the original nominal amount even on bounce/cancellation. Replacement
    // releases a reservation only via a future reviewed replacement procedure.
    const total=linked.reduce((n,c)=>{if(c.currency!==plan.currency)throw conflict("عملة ارتباط سابق غير متوافقة");return n+BigInt(paymentAmountCents(c.amount));},BigInt(amount));
    if(total+BigInt(await directPaidMinor(tx,installment.id,contract))>BigInt(paymentAmountCents(installment.amount)))throw conflict("مجموع الشيكات المرتبطة يتجاوز قيمة الدفعة");
    if(receipt.contractId==null)await tx.update(receiptVouchersTable).set({contractId}).where(eq(receiptVouchersTable.id,receipt.id));
    await tx.insert(installmentChequeLinksTable).values({chequeId:cheque.id,paymentInstallmentId:installment.id,createdBy:user.userId});
    await logAction(user,"UPDATE","cheque",cheque.id,JSON.stringify({operation:"installment_link",contractId,installmentId:installment.id,receiptVoucherId:receipt.id,previousContractId:receipt.contractId,reason:request.reason}),tx);
    return {created:true,chequeId:cheque.id,receiptVoucherId:receipt.id,contractId,installmentId:installment.id};
  });
}
