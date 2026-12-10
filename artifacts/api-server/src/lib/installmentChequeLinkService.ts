import {canonicalInstallmentId} from "./paymentPlanLinks";
import { db, contractsTable, contractPaymentPlansTable, contractPaymentInstallmentsTable, chequesTable, receiptVouchersTable, installmentChequeLinksTable, receiptAllocationsTable, financialMovementsTable,chequeCollectionAttemptsTable } from "@workspace/db";
import { and, eq, or } from "drizzle-orm";
import { lockTenantReceivables } from "./receivables";
import {directPaidMinor,reservedChequeMinor,chequeContractMinor} from "./scopedAllocationTotals";
import { paymentAmountCents } from "./paymentPlan";
import { PaymentPlanError } from "./paymentPlanStore";
import { logAction } from "./audit";
import type { JwtPayload } from "./auth";

const conflict=(message:string)=>new PaymentPlanError(409,message);
type Request={chequeId:number;receiptVoucherId:number;installmentId:number;expectedActiveRevision:number;reason:string;agreedContractCents?:number|null;replacesChequeId?:number|null};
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
    const stableId=await canonicalInstallmentId(tx,contractId,installment);
    const amount=paymentAmountCents(cheque.amount);
    if(receipt.currency!==cheque.currency||!["ILS","USD","JOD"].includes(cheque.currency)||!["ILS","USD","JOD"].includes(plan.currency))throw conflict("عملة الشيك أو السند غير مطابقة");
    const agreed=request.agreedContractCents??null;
    if(cheque.currency===plan.currency?agreed!=null&&agreed!==amount:!Number.isSafeInteger(agreed)||agreed!<=0)throw conflict("حدد معادل الشيك المتفق عليه بعملة العقد دون تخمين سعر الصرف");
    const agreedContractAmount=agreed==null?null:(agreed/100).toFixed(2);
    const nominal=chequeContractMinor({amount:cheque.amount,currency:cheque.currency,agreedContractAmount},plan.currency);
    const [existing]=await tx.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,cheque.id));
    if(existing){
      if(existing.replacesChequeId!==(request.replacesChequeId??null)||existing.paymentInstallmentId!==stableId||receipt.contractId!==contractId||chequeContractMinor({...cheque,agreedContractAmount:existing.agreedContractAmount},plan.currency)!==nominal)throw conflict("الشيك مرتبط مسبقاً بدفعة أخرى أو يحتاج مراجعة");
      return {created:false,chequeId:cheque.id,receiptVoucherId:receipt.id,contractId,installmentId:stableId,activeInstallmentId:installment.id};
    }
    if(!["pending","bounced"].includes(cheque.status))throw conflict("الشيك المحصل أو الملغى يحتاج مراجعة محاسبية");

    if(amount<=0||amount!==paymentAmountCents(receipt.amount)||paymentAmountCents(cheque.amountILS)!==paymentAmountCents(receipt.amountILS)||Number(cheque.exchangeRate)!==Number(receipt.exchangeRate)||Number(cheque.exchangeRate)<=0)throw conflict("مبالغ الشيك والسند غير متطابقة");
    const [allocation]=await tx.select({id:receiptAllocationsTable.id}).from(receiptAllocationsTable).where(eq(receiptAllocationsTable.receiptVoucherId,receipt.id)).limit(1);
    const [posting]=await tx.select({id:financialMovementsTable.id}).from(financialMovementsTable).where(or(and(eq(financialMovementsTable.sourceType,"cheque"),eq(financialMovementsTable.sourceId,cheque.id)),and(eq(financialMovementsTable.sourceType,"receipt"),eq(financialMovementsTable.sourceId,receipt.id)))).limit(1);
    if(allocation||posting)throw conflict("توجد حركات أو تخصيصات سابقة؛ استخدم مسار المصالحة المحاسبية");
    const replacesChequeId=request.replacesChequeId??null;
    if(replacesChequeId!=null){
      const [prior]=await tx.select({id:chequesTable.id,status:chequesTable.status,tenantId:chequesTable.tenantId,installmentId:installmentChequeLinksTable.paymentInstallmentId}).from(installmentChequeLinksTable).innerJoin(chequesTable,eq(chequesTable.id,installmentChequeLinksTable.chequeId)).where(eq(chequesTable.id,replacesChequeId));
      const [retired]=await tx.select({id:chequeCollectionAttemptsTable.id}).from(chequeCollectionAttemptsTable).where(and(eq(chequeCollectionAttemptsTable.chequeId,replacesChequeId),eq(chequeCollectionAttemptsTable.eventType,"retired")));
      const [used]=await tx.select({id:installmentChequeLinksTable.chequeId}).from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.replacesChequeId,replacesChequeId));
      if(replacesChequeId===cheque.id||!prior||prior.status!=="cancelled"||prior.tenantId!==contract.tenantId||prior.installmentId!==stableId||!retired||used)throw conflict("الشيك المستبدل ليس ملغى نهائياً أو لا ينتمي للدفعة نفسها أو سبق استبداله");
    }
    const total=await reservedChequeMinor(tx,stableId,plan.currency)+BigInt(nominal);
    if(total+BigInt(await directPaidMinor(tx,stableId,contract))>BigInt(paymentAmountCents(installment.amount)))throw conflict("مجموع الشيكات المرتبطة يتجاوز قيمة الدفعة");
    if(receipt.contractId==null)await tx.update(receiptVouchersTable).set({contractId}).where(eq(receiptVouchersTable.id,receipt.id));
    await tx.insert(installmentChequeLinksTable).values({chequeId:cheque.id,paymentInstallmentId:stableId,agreedContractAmount,replacesChequeId,createdBy:user.userId});
    await logAction(user,"UPDATE","cheque",cheque.id,JSON.stringify({operation:"installment_link",contractId,installmentId:stableId,activeInstallmentId:installment.id,receiptVoucherId:receipt.id,previousContractId:receipt.contractId,chequeCurrency:cheque.currency,contractCurrency:plan.currency,agreedContractAmount,replacesChequeId,reason:request.reason}),tx);
    return {created:true,chequeId:cheque.id,receiptVoucherId:receipt.id,contractId,installmentId:stableId,activeInstallmentId:installment.id};
  });
}
