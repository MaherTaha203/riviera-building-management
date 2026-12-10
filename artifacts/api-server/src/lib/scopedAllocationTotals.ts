import {db,receiptAllocationsTable,receiptContractSettlementsTable,receiptVouchersTable,chequesTable,installmentChequeLinksTable,rentChargesTable} from "@workspace/db";
import {eq,ne,and,sql} from "drizzle-orm";
import {paymentAmountCents as cents} from "./paymentPlan";
import {foreignCreditEvidence} from "./foreignCreditEvidence";
import {auditLogTable} from "@workspace/db";
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];
const conflict=(message:string)=>Object.assign(new Error(message),{status:409,expose:true});
export function chequeContractMinor(c:{amount:string;currency:string;agreedContractAmount:string|null},currency:string){
 const nominal=cents(c.amount),agreed=c.agreedContractAmount==null?null:cents(c.agreedContractAmount);
 if(c.currency===currency){if(agreed!=null&&agreed!==nominal)throw conflict("معادل شيك بنفس العملة غير مطابق");return nominal;}
 if(agreed==null||agreed<=0)throw conflict("معادل الشيك بعملة العقد غير معتمد");return agreed;
}
export async function scopedAllocationTotals(tx:Tx,charge:typeof rentChargesTable.$inferSelect,contract:{id:number;tenantId:number;currency:string},installmentId:number){
 const rows=await tx.select({allocation:receiptAllocationsTable,settlement:receiptContractSettlementsTable,receipt:receiptVouchersTable,chequeStatus:chequesTable.status,chequeCurrency:chequesTable.currency,chequeAmount:chequesTable.amount,agreedContractAmount:installmentChequeLinksTable.agreedContractAmount,installmentId:installmentChequeLinksTable.paymentInstallmentId}).from(receiptAllocationsTable)
 .innerJoin(receiptVouchersTable,eq(receiptVouchersTable.id,receiptAllocationsTable.receiptVoucherId))
 .leftJoin(receiptContractSettlementsTable,eq(receiptContractSettlementsTable.receiptVoucherId,receiptAllocationsTable.receiptVoucherId))
 .leftJoin(chequesTable,eq(chequesTable.receiptVoucherId,receiptVouchersTable.id))
 .leftJoin(installmentChequeLinksTable,eq(installmentChequeLinksTable.chequeId,chequesTable.id))
 .where(eq(receiptAllocationsTable.rentChargeId,charge.id));
 let settledMinor=0,settledCents=0,directMinor=0;
 for(const r of rows){
  const s=r.settlement,v=r.receipt;
  if(!s||s.contractId!==contract.id||v.contractId!==contract.id||v.tenantId!==contract.tenantId||s.contractCurrency!==contract.currency)throw conflict("تخصيص سابق غير مطابق يحتاج مراجعة");
  if(v.paymentMethod!=="cheque"&&v.currency==="ILS"&&contract.currency==="ILS"&&r.chequeStatus==null&&["cash","bank_transfer"].includes(v.paymentMethod)){
   const applied=cents(s.settlementILS),allocation=cents(r.allocation.amountILS);
   const [sum]=await tx.select({total:sql<string>`coalesce(sum(${receiptAllocationsTable.amountILS}),0)`}).from(receiptAllocationsTable).where(eq(receiptAllocationsTable.receiptVoucherId,v.id));
   if(cents(s.appliedReceiptAmount)!==applied||cents(s.settledContractAmount)!==applied||cents(s.bookedAppliedILS)!==applied||cents(s.unallocatedReceiptAmount)!==cents(s.unallocatedBookedILS)||applied+cents(s.unallocatedBookedILS)!==cents(v.amountILS)||cents(v.amount)!==cents(v.amountILS)||cents(sum.total)!==applied)throw conflict("الرصيد الدائن المخصص غير مطابق");
   directMinor+=allocation;settledMinor+=allocation;settledCents+=allocation;continue;
  }
  if(v.paymentMethod!=="cheque"&&contract.currency!=="ILS"&&r.chequeStatus==null&&["cash","bank_transfer"].includes(v.paymentMethod)&&(await tx.select({id:auditLogTable.id}).from(auditLogTable).where(and(eq(auditLogTable.entityId,v.id),eq(auditLogTable.entityType,"foreign_credit_application"))).limit(1)).length){
   const evidence=await foreignCreditEvidence(tx,v,contract,s);
   const active=evidence.active.filter(a=>a.chargeId===charge.id);
   const minor=active.reduce((n,a)=>n+a.amountCents,0),amount=active.reduce((n,a)=>n+a.settlementCents,0);
   if(amount!==cents(r.allocation.amountILS)||minor<=0)throw conflict("تخصيص رصيد العملة غير مطابق");
   settledMinor+=minor;directMinor+=minor;settledCents+=amount;continue;
  }
  if(cents(s.settlementILS)!==cents(r.allocation.amountILS)||cents(s.appliedReceiptAmount)!==cents(v.amount)||cents(s.unallocatedReceiptAmount)!==0||cents(s.unallocatedBookedILS)!==0)throw conflict("تخصيص سابق غير مطابق يحتاج مراجعة");
  if(v.paymentMethod==="cheque"){if(r.chequeStatus!=="cleared"||r.installmentId!==installmentId||r.chequeCurrency!==v.currency||r.chequeAmount==null||cents(r.chequeAmount)!==cents(v.amount)||cents(s.settledContractAmount)!==chequeContractMinor({amount:r.chequeAmount,currency:r.chequeCurrency,agreedContractAmount:r.agreedContractAmount},contract.currency))throw conflict("ارتباط شيك سابق غير مطابق");}
  else if(["cash","bank_transfer"].includes(v.paymentMethod)&&r.chequeStatus==null&&v.currency===contract.currency&&cents(s.settledContractAmount)===cents(v.amount))directMinor+=cents(s.settledContractAmount);
  else throw conflict("وسيلة دفع سابقة غير مدعومة");
  settledMinor+=cents(s.settledContractAmount);settledCents+=cents(s.settlementILS);
 }
 if(settledCents!==cents(charge.allocatedILS))throw conflict("رصيد التخصيص غير متطابق");
 return {settledMinor,settledCents,directMinor};
}
export async function reservedChequeMinor(tx:Tx,installmentId:number,currency:string){
 const rows=await tx.select({amount:chequesTable.amount,currency:chequesTable.currency,agreedContractAmount:installmentChequeLinksTable.agreedContractAmount}).from(installmentChequeLinksTable).innerJoin(chequesTable,eq(chequesTable.id,installmentChequeLinksTable.chequeId)).where(and(eq(installmentChequeLinksTable.paymentInstallmentId,installmentId),sql`not ("cheques"."status"='cancelled' and exists(select 1 from cheque_collection_attempts e where e.cheque_id="cheques"."id" and e.event_type='retired'))`));
 return rows.reduce((n,c)=>n+BigInt(chequeContractMinor(c,currency)),0n);
}
export async function directPaidMinor(tx:Tx,installmentId:number,contract:{id:number;tenantId:number;currency:string}){
 const [charge]=await tx.select().from(rentChargesTable).where(and(eq(rentChargesTable.contractId,contract.id),eq(rentChargesTable.paymentInstallmentId,installmentId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled")));
 return charge?(await scopedAllocationTotals(tx,charge,contract,installmentId)).directMinor:0;
}
