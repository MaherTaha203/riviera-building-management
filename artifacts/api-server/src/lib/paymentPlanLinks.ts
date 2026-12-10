import { db, installmentChequeLinksTable, contractPaymentInstallmentsTable, contractPaymentPlansTable, chequesTable, receiptVouchersTable, receiptContractSettlementsTable } from "@workspace/db";
import { asc, eq } from "drizzle-orm";

type Exec = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
/** A persisted cheque association is financial history even if uncollected,
 * bounced or cancelled. Never infer identity from amount/date/payment notes.
 * The REC-INT-03 writer must take the same tenant advisory lock as every
 * agreement mutation before checking active revision and inserting a link. */
export async function readContractInstallmentChequeLinks(exec:Exec, contractId:number) {
  return exec.select({
    installmentId:contractPaymentInstallmentsTable.id,
    planId:contractPaymentPlansTable.id,
    planRevision:contractPaymentPlansTable.revision,
    planStatus:contractPaymentPlansTable.status,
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
}
export type InstallmentChequeLink = Awaited<ReturnType<typeof readContractInstallmentChequeLinks>>[number];
/** A link to an earlier revision is not carried by matching its date or value.
 * Generation fails closed until explicit, reviewed identity carry-forward
 * exists. A cheque without a receipt is permitted here; it is not collected. */
export function hasUnresolvedInstallmentLinks(links:readonly InstallmentChequeLink[], contract:{id:number;tenantId:number;currency?:string}, activePlanId:number|null) {
  return links.some(l=>l.planId!==activePlanId||l.planStatus!=="approved"||l.chequeType!=="incoming"||l.chequeTenantId!==contract.tenantId||(contract.currency!=null&&l.chequeCurrency!==contract.currency&&(l.agreedContractAmount==null||Number(l.agreedContractAmount)<=0))||
    (l.receiptVoucherId!=null&&(l.receiptTenantId!==contract.tenantId||(l.receiptContractId!=null&&l.receiptContractId!==contract.id))));
}
export const installmentLinkRevisionError = "للجدول دفعات مرتبطة بشيكات أو تسويات فعلية؛ يلزم إجراء مراجعة يحافظ على هويتها قبل تغيير الإصدار. إعادة تقديم الشيك لا تتطلب تغيير الجدول.";

export async function hasScopedReceiptHistory(exec:Exec,contractId:number){return (await exec.select({id:receiptContractSettlementsTable.receiptVoucherId}).from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.contractId,contractId)).limit(1)).length>0;}
