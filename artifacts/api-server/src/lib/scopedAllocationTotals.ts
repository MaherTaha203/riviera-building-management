import {db,receiptAllocationsTable,receiptContractSettlementsTable,receiptVouchersTable,chequesTable,installmentChequeLinksTable,rentChargesTable} from "@workspace/db";
import {eq,ne,and} from "drizzle-orm";
import {paymentAmountCents as cents} from "./paymentPlan";
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];
const conflict=(message:string)=>Object.assign(new Error(message),{status:409,expose:true});
export async function scopedAllocationTotals(tx:Tx,charge:typeof rentChargesTable.$inferSelect,contract:{id:number;tenantId:number;currency:string},installmentId:number){
 const rows=await tx.select({allocation:receiptAllocationsTable,settlement:receiptContractSettlementsTable,receipt:receiptVouchersTable,chequeStatus:chequesTable.status,installmentId:installmentChequeLinksTable.paymentInstallmentId}).from(receiptAllocationsTable)
 .innerJoin(receiptVouchersTable,eq(receiptVouchersTable.id,receiptAllocationsTable.receiptVoucherId))
 .leftJoin(receiptContractSettlementsTable,eq(receiptContractSettlementsTable.receiptVoucherId,receiptAllocationsTable.receiptVoucherId))
 .leftJoin(chequesTable,eq(chequesTable.receiptVoucherId,receiptVouchersTable.id))
 .leftJoin(installmentChequeLinksTable,eq(installmentChequeLinksTable.chequeId,chequesTable.id))
 .where(eq(receiptAllocationsTable.rentChargeId,charge.id));
 let settledMinor=0,settledCents=0,directMinor=0;
 for(const r of rows){
  const s=r.settlement,v=r.receipt;
  if(!s||s.contractId!==contract.id||v.contractId!==contract.id||v.tenantId!==contract.tenantId||s.contractCurrency!==contract.currency||v.currency!==contract.currency||cents(s.settlementILS)!==cents(r.allocation.amountILS)||cents(s.appliedReceiptAmount)!==cents(v.amount)||cents(s.settledContractAmount)!==cents(v.amount)||cents(s.unallocatedReceiptAmount)!==0||cents(s.unallocatedBookedILS)!==0)throw conflict("تخصيص سابق غير مطابق يحتاج مراجعة");
  if(v.paymentMethod==="cheque"){if(r.chequeStatus!=="cleared"||r.installmentId!==installmentId)throw conflict("ارتباط شيك سابق غير مطابق");}
  else if(["cash","bank_transfer"].includes(v.paymentMethod)&&r.chequeStatus==null)directMinor+=cents(s.settledContractAmount);
  else throw conflict("وسيلة دفع سابقة غير مدعومة");
  settledMinor+=cents(s.settledContractAmount);settledCents+=cents(s.settlementILS);
 }
 if(settledCents!==cents(charge.allocatedILS))throw conflict("رصيد التخصيص غير متطابق");
 return {settledMinor,settledCents,directMinor};
}
export async function reservedChequeMinor(tx:Tx,installmentId:number,currency:string){
 const rows=await tx.select({amount:chequesTable.amount,currency:chequesTable.currency}).from(installmentChequeLinksTable).innerJoin(chequesTable,eq(chequesTable.id,installmentChequeLinksTable.chequeId)).where(eq(installmentChequeLinksTable.paymentInstallmentId,installmentId));
 return rows.reduce((n,c)=>{if(c.currency!==currency)throw conflict("عملة الشيك المرتبط غير متوافقة");return n+BigInt(cents(c.amount));},0n);
}
export async function directPaidMinor(tx:Tx,installmentId:number,contract:{id:number;tenantId:number;currency:string}){
 const [charge]=await tx.select().from(rentChargesTable).where(and(eq(rentChargesTable.contractId,contract.id),eq(rentChargesTable.paymentInstallmentId,installmentId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled")));
 return charge?(await scopedAllocationTotals(tx,charge,contract,installmentId)).directMinor:0;
}
