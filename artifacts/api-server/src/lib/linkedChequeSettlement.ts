import {readContractInstallmentChequeLinks} from "./paymentPlanLinks";
import { db, rentChargesTable, receiptAllocationsTable, receiptContractSettlementsTable, installmentChequeLinksTable, chequesTable, receiptVouchersTable, contractsTable, financialMovementsTable, chargeAdjustmentsTable, tenantsTable } from "@workspace/db";
import { and, eq, ne, sql, isNull } from "drizzle-orm";
import { approvedPaymentSchedule } from "./receivables";
import { paymentAmountCents } from "./paymentPlan";
import { scopedAllocationTotals,chequeContractMinor } from "./scopedAllocationTotals";
import { settlementAmounts } from "./settlementAmounts";
import { resolveBankAccountId, requireSystemAccountId, SYSTEM_ACCOUNTS } from "./accounts";
import { postJournalEntry, reverseMovement, type JournalLeg } from "./ledger";
import { applyBankDelta } from "./bank";

type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];
type Cheque=typeof chequesTable.$inferSelect;
type Receipt=typeof receiptVouchersTable.$inferSelect;
const conflict=(message:string)=>Object.assign(new Error(message),{status:409,expose:true});
const cents=paymentAmountCents;
const money=(v:number)=>(v/100).toFixed(2);
const number=(v:number)=>v/100;

// Only called inside the voucher→cheque→tenant locked lifecycle transaction.
export async function collectLinkedCheque(tx:Tx,cheque:Cheque,receipt:Receipt,bankId:number,date:string,actor:number,requestKey:string,actualBookedCents:number){
  if(cheque.type!=="incoming"||cheque.tenantId==null||receipt.tenantId!==cheque.tenantId||receipt.contractId==null||cheque.receiptVoucherId!==receipt.id||receipt.paymentMethod!=="cheque")throw conflict("تعارض هوية السند والشيك");
  const [contract]=await tx.select().from(contractsTable).where(eq(contractsTable.id,receipt.contractId)).for("update");
  if(!contract||contract.tenantId!==cheque.tenantId||contract.status!=="active")throw conflict("العقد غير نشط أو غير مطابق");
  const [link]=await tx.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,cheque.id));
  const schedule=await approvedPaymentSchedule(tx,contract);
  const resolved=(await readContractInstallmentChequeLinks(tx,contract.id)).find(x=>x.chequeId===cheque.id);
  const installment=schedule?.installments.find(x=>x.id===resolved?.activeInstallmentId);
  if(!installment||!schedule||!link||schedule.plan.currency!==contract.currency||receipt.currency!==cheque.currency||cents(receipt.amount)!==cents(cheque.amount)||cents(receipt.amountILS)!==cents(cheque.amountILS)||Number(receipt.exchangeRate)!==Number(cheque.exchangeRate))throw conflict("معلومات الدفعة أو العملة أو قيمة الشيك غير متطابقة");
  // Deliberately require an already issued, unadjusted rent charge. No
  // implicit issuance or guessing at legacy allocations in a collect action.
  const [charge]=await tx.select().from(rentChargesTable).where(and(eq(rentChargesTable.contractId,contract.id),eq(rentChargesTable.paymentInstallmentId,link.paymentInstallmentId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).for("update");
  if(!charge||charge.tenantId!==contract.tenantId||cents(charge.amountILS)!==installment.amountILSCents||charge.dueDate!==installment.dueDate)throw conflict("أصدر الاستحقاق المطابق للدفعة قبل تسجيل التحصيل");
  if((await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,charge.id)).limit(1)).length)throw conflict("استحقاق معدل يحتاج مراجعة محاسبية");
  const [prior]=await tx.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,receipt.id));
  if(prior||(await tx.select({id:receiptAllocationsTable.id}).from(receiptAllocationsTable).where(eq(receiptAllocationsTable.receiptVoucherId,receipt.id)).limit(1)).length)throw conflict("السند مسوى أو له تخصيص سابق");
  const active=await tx.select({id:financialMovementsTable.id}).from(financialMovementsTable).where(and(eq(financialMovementsTable.sourceType,"cheque"),eq(financialMovementsTable.sourceId,cheque.id),isNull(financialMovementsTable.reversesId),sql`not exists(select 1 from financial_movements r where r.reverses_id=${financialMovementsTable.id})`));
  if(active.length)throw conflict("توجد قيود تحصيل سابقة غير معكوسة");
  const {settledMinor,settledCents}=await scopedAllocationTotals(tx,charge,contract,link.paymentInstallmentId);
  if(receipt.currency==="ILS"&&actualBookedCents!==cents(receipt.amount))throw conflict("المبلغ المحصل بالشيكل يجب أن يطابق قيمة الشيك بالشيكل");
  const a=settlementAmounts({installmentMinor:installment.amountCents,installmentCents:installment.amountILSCents,settledMinor,settledCents,receiptMinor:chequeContractMinor({...cheque,agreedContractAmount:link.agreedContractAmount},contract.currency),bookedCents:actualBookedCents});
  if(a.unallocatedMinor!==0||a.settlementCents<=0)throw conflict("قيمة الشيك تتجاوز المتبقي؛ يلزم مراجعة الرصيد الدائن");
  const bank=await resolveBankAccountId(tx,bankId);
  if(bank==null)throw conflict("الحساب البنكي غير مربوط بالدفتر");
  const ar=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE);
  const party={relatedPartyType:"tenant",relatedPartyId:contract.tenantId,reference:"receipt #"+receipt.id};
  const legs:JournalLeg[]=[{accountId:bank,direction:"credit",amountILS:number(actualBookedCents),...party},{accountId:ar,direction:"debit",amountILS:number(a.receivableCents),...party}];
  if(a.fxCents!==0)legs.push({accountId:await requireSystemAccountId(tx,a.fxCents>0?SYSTEM_ACCOUNTS.FX_GAIN:SYSTEM_ACCOUNTS.FX_LOSS),direction:a.fxCents>0?"debit":"credit",amountILS:number(Math.abs(a.fxCents)),...party});
  await postJournalEntry(tx,legs,{sourceType:"cheque",sourceId:cheque.id,txnDate:date,createdBy:actor,idempotencyKey:"cheque-settlement:"+cheque.id+":"+requestKey});
  await tx.insert(receiptContractSettlementsTable).values({receiptVoucherId:receipt.id,contractId:contract.id,contractCurrency:contract.currency,effectiveDate:date,appliedReceiptAmount:receipt.amount,unallocatedReceiptAmount:"0",settledContractAmount:money(a.appliedMinor),bookedAppliedILS:money(a.bookedAppliedCents),settlementILS:money(a.settlementCents),unallocatedBookedILS:"0",createdBy:actor});
  await tx.insert(receiptAllocationsTable).values({receiptVoucherId:receipt.id,rentChargeId:charge.id,amountILS:money(a.settlementCents)});
  const next=settledCents+a.settlementCents;
  await tx.update(rentChargesTable).set({allocatedILS:money(next),status:next===installment.amountILSCents?"settled":"open"}).where(eq(rentChargesTable.id,charge.id));
  await applyBankDelta(tx,{bankAccountId:bankId},number(actualBookedCents));
  await tx.update(tenantsTable).set({balance:sql`${tenantsTable.balance} + ${number(a.receivableCents)}`}).where(eq(tenantsTable.id,contract.tenantId));
  return a;
}

export async function reverseLinkedCheque(tx:Tx,cheque:Cheque,receipt:Receipt,bankId:number,date:string,actor:number){
  const [s]=await tx.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,receipt.id));
  if(!s||cheque.bankAccountId!==bankId||cheque.tenantId==null||receipt.tenantId!==cheque.tenantId||s.contractId!==receipt.contractId)throw conflict("لا توجد تسوية مطابقة لعكسها");
  const rows=await tx.select().from(receiptAllocationsTable).where(eq(receiptAllocationsTable.receiptVoucherId,receipt.id));
  if(rows.length!==1||cents(rows[0].amountILS)!==cents(s.settlementILS)||cents(s.unallocatedBookedILS)!==0||cents(s.bookedAppliedILS)<=0)throw conflict("تسوية غير متطابقة؛ يلزم تدقيق");
  const [charge]=await tx.select().from(rentChargesTable).where(eq(rentChargesTable.id,rows[0].rentChargeId)).for("update");
  if(!charge||charge.contractId!==s.contractId||charge.tenantId!==cheque.tenantId||charge.status==="cancelled"||cents(charge.allocatedILS)<cents(s.settlementILS))throw conflict("الاستحقاق الأصلي غير متطابق");
  const active=await tx.select().from(financialMovementsTable).where(and(eq(financialMovementsTable.sourceType,"cheque"),eq(financialMovementsTable.sourceId,cheque.id),isNull(financialMovementsTable.reversesId),sql`not exists(select 1 from financial_movements r where r.reverses_id=${financialMovementsTable.id})`));
  const legacyFx=active.filter(m=>m.idempotencyKey?.startsWith("legacy-cheque-fx:"+cheque.id+":"));
  const legacy=legacyFx.length===2&&active.length===4&&new Set(active.map(m=>m.entryId)).size===2&&new Set(legacyFx.map(m=>m.entryId)).size===1;
  if(active.length<2||(!legacy&&new Set(active.map(m=>m.entryId)).size!==1)||active.some(m=>m.txnDate!==s.effectiveDate))throw conflict("قيود التحصيل الأصلية غير مطابقة");
  // Verify the entire source journal before changing any projection. A
  // damaged or mismatched journal must never be silently reversed.
  const bank=await resolveBankAccountId(tx,bankId);
  const ar=await requireSystemAccountId(tx,SYSTEM_ACCOUNTS.RECEIVABLE);
  const net=(id:number|null)=>active.filter(m=>m.accountId===id).reduce((n,m)=>n+(m.direction==="credit"?1:-1)*cents(m.amountILS),0);
  const fx=cents(s.bookedAppliedILS)-cents(s.settlementILS);
  const fxId=fx===0?null:await requireSystemAccountId(tx,fx>0?SYSTEM_ACCOUNTS.FX_GAIN:SYSTEM_ACCOUNTS.FX_LOSS);
  if(legacy){
   const originals=active.filter(m=>!legacyFx.some(x=>x.id===m.id));
   const originalAmount=cents(s.bookedAppliedILS),delta=Math.abs(fx);
   if(fx===0||originals.length!==2||originals[0].entryId==null||originals[0].entryId!==originals[1].entryId||!originals.some(m=>m.accountId===bank&&m.direction==="credit"&&cents(m.amountILS)===originalAmount)||!originals.some(m=>m.accountId===ar&&m.direction==="debit"&&cents(m.amountILS)===originalAmount)||!legacyFx.some(m=>m.accountId===ar&&m.direction===(fx>0?"credit":"debit")&&cents(m.amountILS)===delta)||!legacyFx.some(m=>m.accountId===fxId&&m.direction===(fx>0?"debit":"credit")&&cents(m.amountILS)===delta))throw conflict("قيد المصالحة التاريخية غير مطابق");
  }
  if(bank==null||active.length!==(fx===0?2:legacy?4:3)||net(bank)!==cents(s.bookedAppliedILS)||net(ar)!==-cents(s.settlementILS)||fx!==0&&net(fxId)!==-fx||active.some(m=>m.relatedPartyType!=="tenant"||m.relatedPartyId!==cheque.tenantId))throw conflict("قيود التحصيل لا تطابق التسوية الأصلية؛ يلزم تدقيق");
  for(const m of active)await reverseMovement(tx,m.id,{createdBy:actor,reason:"actual cheque return",actualReturnDate:date});
  await tx.delete(receiptAllocationsTable).where(eq(receiptAllocationsTable.id,rows[0].id));
  await tx.delete(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,receipt.id));
  const next=cents(charge.allocatedILS)-cents(s.settlementILS);
  await tx.update(rentChargesTable).set({allocatedILS:money(next),status:"open"}).where(eq(rentChargesTable.id,charge.id));
  await applyBankDelta(tx,{bankAccountId:bankId},-Number(s.bookedAppliedILS));
  await tx.update(tenantsTable).set({balance:sql`${tenantsTable.balance} - ${Number(s.settlementILS)}`}).where(eq(tenantsTable.id,cheque.tenantId));
  return {appliedMinor:cents(s.settledContractAmount),settlementCents:cents(s.settlementILS),bookedAppliedCents:cents(s.bookedAppliedILS),fxCents:cents(s.bookedAppliedILS)-cents(s.settlementILS)};
}
