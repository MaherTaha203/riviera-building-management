import { db, installmentChequeLinksTable, contractPaymentInstallmentsTable, contractPaymentPlansTable, chequesTable, receiptVouchersTable, receiptContractSettlementsTable,rentChargesTable } from "@workspace/db";
import { asc, eq,and,ne } from "drizzle-orm";

type Exec = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
/** A persisted cheque association is financial history even if uncollected,
 * bounced or cancelled. Never infer identity from amount/date/payment notes.
 * The REC-INT-03 writer must take the same tenant advisory lock as every
 * agreement mutation before checking active revision and inserting a link. */
export async function readContractInstallmentChequeLinks(exec:Exec, contractId:number) {
  const rows=await exec.select({
    installmentId:contractPaymentInstallmentsTable.id,
    planId:contractPaymentPlansTable.id,
    planRevision:contractPaymentPlansTable.revision,
    planStatus:contractPaymentPlansTable.status,planCurrency:contractPaymentPlansTable.currency,originalAmount:contractPaymentInstallmentsTable.amount,originalDueDate:contractPaymentInstallmentsTable.dueDate,
    chequeId:chequesTable.id,
    chequeCurrency:chequesTable.currency,agreedContractAmount:installmentChequeLinksTable.agreedContractAmount,replacesChequeId:installmentChequeLinksTable.replacesChequeId,
    chequeNumber:chequesTable.chequeNumber,
    chequeStatus:chequesTable.status,
    chequeType:chequesTable.type,
    chequeTenantId:chequesTable.tenantId,
    receiptVoucherId:chequesTable.receiptVoucherId,
    receiptTenantId:receiptVouchersTable.tenantId,
    receiptContractId:receiptVouchersTable.contractId,
  }).from(installmentChequeLinksTable)
    .innerJoin(contractPaymentInstallmentsTable,eq(installmentChequeLinksTable.paymentInstallmentId,contractPaymentInstallmentsTable.id))
    .innerJoin(contractPaymentPlansTable,eq(contractPaymentInstallmentsTable.planId,contractPaymentPlansTable.id))
    .innerJoin(chequesTable,eq(installmentChequeLinksTable.chequeId,chequesTable.id))
    .leftJoin(receiptVouchersTable,eq(chequesTable.receiptVoucherId,receiptVouchersTable.id))
    .where(eq(contractPaymentPlansTable.contractId,contractId))
    .orderBy(asc(contractPaymentInstallmentsTable.id),asc(chequesTable.id));
  const [active]=await exec.select().from(contractPaymentPlansTable).where(and(eq(contractPaymentPlansTable.contractId,contractId),eq(contractPaymentPlansTable.status,"approved")));
  const activeRows=active?await exec.select().from(contractPaymentInstallmentsTable).where(eq(contractPaymentInstallmentsTable.planId,active.id)):[];
  const charges=rows.length?await exec.select().from(rentChargesTable).where(and(eq(rentChargesTable.contractId,contractId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))):[];
  return rows.map(r=>{
    const originalCharge=charges.find(c=>c.paymentInstallmentId===r.installmentId);
    const carried=r.planStatus==="superseded"?activeRows.find(x=>(x.carriedInstallmentId===r.installmentId||(originalCharge!=null&&x.carriedChargeId===originalCharge.id))&&x.dueDate===r.originalDueDate&&Number(x.amount)===Number(r.originalAmount)):undefined;
    const current=r.planId===active?.id&&r.planStatus==="approved"?r.installmentId:carried&&active?.currency===r.planCurrency?carried.id:null;
    return {...r,activePlanId:active?.id??null,activeInstallmentId:current,issuedChargeId:originalCharge?.id??null};
  });
}
export type InstallmentChequeLink = Awaited<ReturnType<typeof readContractInstallmentChequeLinks>>[number];
/** A link to an earlier revision is not carried by matching its date or value.
 * Generation fails closed until explicit, reviewed identity carry-forward
 * exists. A cheque without a receipt is permitted here; it is not collected. */
export function hasUnresolvedInstallmentLinks(links:readonly InstallmentChequeLink[], contract:{id:number;tenantId:number;currency?:string}, activePlanId:number|null) {
  return links.some(l=>l.activePlanId!==activePlanId||l.activeInstallmentId==null||l.chequeType!=="incoming"||l.chequeTenantId!==contract.tenantId||(contract.currency!=null&&l.chequeCurrency!==contract.currency&&(l.agreedContractAmount==null||Number(l.agreedContractAmount)<=0))||
    (l.receiptVoucherId!=null&&(l.receiptTenantId!==contract.tenantId||(l.receiptContractId!=null&&l.receiptContractId!==contract.id))));
}
export const installmentLinkRevisionError = "للجدول دفعات مرتبطة بشيكات أو تسويات فعلية؛ يلزم إجراء مراجعة يحافظ على هويتها قبل تغيير الإصدار. إعادة تقديم الشيك لا تتطلب تغيير الجدول.";

export async function hasScopedReceiptHistory(exec:Exec,contractId:number){return (await exec.select({id:receiptContractSettlementsTable.receiptVoucherId}).from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.contractId,contractId)).limit(1)).length>0;}

/** For a carried issued row, financial identity remains the installment that
 * originally issued the charge. Never retarget a link to a copied row. */
export async function canonicalInstallmentId(exec:Exec,contractId:number,row:{id:number;carriedChargeId:number|null;carriedInstallmentId?:number|null;dueDate:string}){
 if(row.carriedInstallmentId!=null){
  const [origin]=await exec.select({row:contractPaymentInstallmentsTable,plan:contractPaymentPlansTable}).from(contractPaymentInstallmentsTable).innerJoin(contractPaymentPlansTable,eq(contractPaymentPlansTable.id,contractPaymentInstallmentsTable.planId)).where(eq(contractPaymentInstallmentsTable.id,row.carriedInstallmentId));
  if(!origin||origin.plan.contractId!==contractId||origin.plan.status!=="superseded"||origin.row.carriedInstallmentId!=null||origin.row.dueDate!==row.dueDate)throw Object.assign(new Error("هوية الدفعة الأصلية غير مطابقة"),{status:409,expose:true});
  if(row.carriedChargeId==null)return origin.row.id;
 }
 if(row.carriedChargeId==null)return row.id;
 const [charge]=await exec.select().from(rentChargesTable).where(and(eq(rentChargesTable.id,row.carriedChargeId),eq(rentChargesTable.contractId,contractId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled")));
 if(!charge||charge.paymentInstallmentId==null||charge.dueDate!==row.dueDate||(row.carriedInstallmentId!=null&&charge.paymentInstallmentId!==row.carriedInstallmentId))throw Object.assign(new Error("الدفعة التاريخية لا تحمل معرفاً مالياً أصلياً صالحاً"),{status:409,expose:true});
 return charge.paymentInstallmentId;
}
