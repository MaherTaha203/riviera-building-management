import { db, contractsTable, contractPaymentPlansTable, contractPaymentInstallmentsTable, rentChargesTable } from "@workspace/db";
import { asc, desc, eq, and, ne } from "drizzle-orm";
import { contractChargeSchedule, lockTenantReceivables, approvedPaymentSchedule } from "./receivables";
import { paymentAmountCents, validatePaymentPlan, type PaymentPlanRow } from "./paymentPlan";
import { logAction } from "./audit";
import type { JwtPayload } from "./auth";
import { readContractInstallmentChequeLinks, hasUnresolvedInstallmentLinks, installmentLinkRevisionError, hasScopedReceiptHistory } from "./paymentPlanLinks";

export class PaymentPlanError extends Error {
  readonly expose = true;
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}

type Contract = typeof contractsTable.$inferSelect;

/** Snapshot of the original agreement, NOT a balance due. Legacy amount basis
 * remains authoritative until a manual plan is approved by a future workflow. */
export function paymentAgreement(contract: Contract, active?: typeof contractPaymentPlansTable.$inferSelect | null) {
  if(active?.recognitionSnapshot) return {total:active.total,totalILS:active.totalILS,currency:active.currency,exchangeRate:active.exchangeRate,startDate:contract.startDate,endDate:contract.endDate};
  const periods = contractChargeSchedule(contract, contract.endDate);
  const unitCents = paymentAmountCents(contract.rentAmount);
  const totalCents = contract.rentBasis === "annual" ? unitCents : unitCents * periods.length;
  const totalILSCents = periods.reduce((sum, p) => sum + Math.round(p.amountILS * 100), 0);
  if (!Number.isSafeInteger(totalCents) || !Number.isSafeInteger(totalILSCents) ||
      totalCents <= 0 || totalILSCents <= 0 || periods.length === 0) {
    throw new PaymentPlanError(400, "قيمة العقد أو عدد فتراته غير صالح لإعداد جدول الدفعات");
  }
  const total = (totalCents / 100).toFixed(2);
  const totalILS = (totalILSCents / 100).toFixed(2);
  paymentAmountCents(total); paymentAmountCents(totalILS);
  return { total, totalILS, currency: contract.currency, exchangeRate: contract.exchangeRate,
    startDate: contract.startDate, endDate: contract.endDate };
}

export async function readPaymentPlans(contractId: number) {
  const [contract] = await db.select().from(contractsTable).where(eq(contractsTable.id, contractId));
  if (!contract) throw new PaymentPlanError(404, "العقد غير موجود");
  const plans = await db.select().from(contractPaymentPlansTable)
    .where(eq(contractPaymentPlansTable.contractId, contractId)).orderBy(desc(contractPaymentPlansTable.revision));
  const latest = plans[0] ?? null;
  const installments = latest ? await db.select().from(contractPaymentInstallmentsTable)
    .where(eq(contractPaymentInstallmentsTable.planId, latest.id)).orderBy(asc(contractPaymentInstallmentsTable.position)) : [];
  const [history] = await db.select({id:rentChargesTable.id}).from(rentChargesTable).where(eq(rentChargesTable.contractId,contractId)).limit(1);
  const issued = await db.select({id:rentChargesTable.id,dueDate:rentChargesTable.dueDate,periodStart:rentChargesTable.periodStart,periodEnd:rentChargesTable.periodEnd,installmentId:rentChargesTable.paymentInstallmentId,amountILS:rentChargesTable.amountILS,allocatedILS:rentChargesTable.allocatedILS,status:rentChargesTable.status}).from(rentChargesTable).where(and(eq(rentChargesTable.contractId,contractId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled")));
  const active=plans.find(p=>p.status==="approved")??null;
  const links=await readContractInstallmentChequeLinks(db,contractId);
  const publicLinks=links.map(l=>({installmentId:l.installmentId,activeInstallmentId:l.activeInstallmentId,planRevision:l.planRevision,chequeId:l.chequeId,chequeNumber:l.chequeNumber,chequeStatus:l.chequeStatus,chequeCurrency:l.chequeCurrency,agreedContractAmount:l.agreedContractAmount,replacesChequeId:l.replacesChequeId,receiptVoucherId:l.receiptVoucherId}));
  const activeRows=active?(latest?.id===active.id?installments:await db.select().from(contractPaymentInstallmentsTable).where(eq(contractPaymentInstallmentsTable.planId,active.id)).orderBy(asc(contractPaymentInstallmentsTable.position))):[];
  return { tenantId:contract.tenantId,activeInstallments:activeRows.map(r=>({id:r.id,dueDate:r.dueDate,amount:r.amount,issued:issued.find(c=>r.carriedChargeId!=null?c.id===r.carriedChargeId:c.installmentId===(r.carriedInstallmentId??r.id))??null})),issuedCharges:issued, agreement:paymentAgreement(contract,active),latest,
    installments:installments.map(r=>({...r,issued:issued.find(c=>r.carriedChargeId!=null?c.id===r.carriedChargeId:c.installmentId===(r.carriedInstallmentId??r.id))??null,
      linkedCheques:publicLinks.filter(l=>l.activeInstallmentId===r.id),identityProtected:links.some(l=>l.activeInstallmentId===r.id)})),
    revisions:plans,active,hasHistory:!!history,linkedCheques:publicLinks,
    canRescheduleProtectedTail:!!active&&activeRows.length>0&&links.every(l=>l.activeInstallmentId!=null)&&!activeRows.slice(-1).some(r=>r.carriedInstallmentId!=null||links.some(l=>l.activeInstallmentId===r.id)||issued.some(c=>r.carriedChargeId!=null?c.id===r.carriedChargeId:c.installmentId===(r.carriedInstallmentId??r.id))),
    canAmendProtectedTail:!!active&&contract.currency==="ILS"&&links.every(l=>l.activeInstallmentId!=null),
    scheduleRevisionBlocked:links.length>0||await hasScopedReceiptHistory(db,contractId),linkReviewRequired:hasUnresolvedInstallmentLinks(links,contract,active?.id??null) };
}

/** Append a revision; never edit or remove a saved installment. Saving a draft
 * neither issues charges nor posts a ledger movement. Tenant lock serializes
 * concurrent revisions and future approval/generation. A stale client must
 * reload rather than silently overwrite another user's draft. */
export async function savePaymentPlanDraft(contractId: number, rows: readonly PaymentPlanRow[], expectedRevision: number, user: JwtPayload, activate = false) {
  return db.transaction(async tx => {
    const [initial] = await tx.select().from(contractsTable).where(eq(contractsTable.id, contractId));
    if (!initial) throw new PaymentPlanError(404, "العقد غير موجود");
    await lockTenantReceivables(tx, initial.tenantId);
    const [contract] = await tx.select().from(contractsTable).where(eq(contractsTable.id, contractId)).for("update");
    if (!contract) throw new PaymentPlanError(404, "العقد غير موجود");
    const [latest] = await tx.select().from(contractPaymentPlansTable)
      .where(eq(contractPaymentPlansTable.contractId, contractId)).orderBy(desc(contractPaymentPlansTable.revision)).limit(1);
    if ((latest?.revision ?? 0) !== expectedRevision) {
      throw new PaymentPlanError(409, "تم تغيير جدول الدفعات؛ أعد تحميله قبل الحفظ");
    }
    const [active] = await tx.select().from(contractPaymentPlansTable).where(and(eq(contractPaymentPlansTable.contractId,contractId),eq(contractPaymentPlansTable.status,"approved"))).limit(1);
    if ((await readContractInstallmentChequeLinks(tx,contractId)).length||await hasScopedReceiptHistory(tx,contractId)) throw new PaymentPlanError(409,installmentLinkRevisionError);
    if (activate && contract.status !== "active") throw new PaymentPlanError(409,"يمكن اعتماد جدول لعقد نشط فقط");
    if (active || activate) {
      const [history] = await tx.select({id:rentChargesTable.id}).from(rentChargesTable).where(eq(rentChargesTable.contractId,contractId)).limit(1);
      if (history) throw new PaymentPlanError(409,"توجد استحقاقات سابقة؛ يلزم مسار إعادة الجدولة المحاسبي المخصص");
    }
    const agreement = paymentAgreement(contract,active);
    let validated;
    try { validated = validatePaymentPlan({ ...agreement, rows, requireComplete:activate }); }
    catch { throw new PaymentPlanError(400, "تحقق من مبالغ الدفعات وتواريخها ضمن مدة العقد"); }
    if (validated.differenceCents < 0) throw new PaymentPlanError(400, "مجموع الدفعات يتجاوز قيمة العقد");
    if(activate) await tx.update(contractPaymentPlansTable).set({status:"superseded"}).where(and(eq(contractPaymentPlansTable.contractId,contractId),eq(contractPaymentPlansTable.status,"approved")));
    const [plan] = await tx.insert(contractPaymentPlansTable).values({
      contractId, revision: expectedRevision + 1, status: activate?"approved":"draft", currency: agreement.currency,
      exchangeRate: agreement.exchangeRate, total: agreement.total, totalILS: agreement.totalILS,
      recognitionSnapshot:active?.recognitionSnapshot??null,
      createdBy: user.userId,
    }).returning();
    const installments = validated.rows.length === 0 ? [] : await tx.insert(contractPaymentInstallmentsTable)
      .values(validated.rows.map((row, index) => ({ planId: plan.id, position: index + 1,
        dueDate: row.dueDate, amount: (row.amountCents / 100).toFixed(2), paymentMethod: row.paymentMethod??null, paymentDetails:row.paymentDetails??null }))).returning();
    if(activate){try{await approvedPaymentSchedule(tx,contract);}catch{throw new PaymentPlanError(400,"تعذر مطابقة جدول الدفعات مع الفترات المحاسبية");}}
    await logAction(user, "CREATE", "contract_payment_plan", plan.id,
      JSON.stringify({ contractId, revision: plan.revision, status:plan.status, count: installments.length, total: agreement.total, scheduled: (validated.scheduledCents / 100).toFixed(2) }), tx);
    return { agreement, plan, installments, complete: validated.complete, difference: (validated.differenceCents / 100).toFixed(2) };
  });
}

/** Activation is an explicit action, not a posting. Historical charges must
 * never be replaced automatically. Conversion of a previously charged contract
 * needs a separate reviewed migration/reconciliation workflow. */
export async function approvePaymentPlan(contractId: number, expectedRevision: number, user: JwtPayload) {
  return db.transaction(async tx => {
    const [initial] = await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId));
    if (!initial) throw new PaymentPlanError(404,"العقد غير موجود");
    await lockTenantReceivables(tx, initial.tenantId);
    const [contract] = await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId)).for("update");
    if (!contract) throw new PaymentPlanError(404,"العقد غير موجود");
    if (contract.status !== "active") throw new PaymentPlanError(409,"يمكن اعتماد جدول لعقد نشط فقط");
    const [latest] = await tx.select().from(contractPaymentPlansTable).where(eq(contractPaymentPlansTable.contractId,contractId))
      .orderBy(desc(contractPaymentPlansTable.revision)).limit(1);
    if (!latest || latest.revision !== expectedRevision) throw new PaymentPlanError(409,"تم تغيير الجدول؛ أعد تحميله");
    if (latest.status === "approved") return {plan:latest,alreadyApproved:true};
    if (latest.status !== "draft") throw new PaymentPlanError(409,"الجدول ليس مسودة قابلة للاعتماد");
    if ((await readContractInstallmentChequeLinks(tx,contractId)).length||await hasScopedReceiptHistory(tx,contractId)) throw new PaymentPlanError(409,installmentLinkRevisionError);
    const [history] = await tx.select({id:rentChargesTable.id}).from(rentChargesTable).where(eq(rentChargesTable.contractId,contractId)).limit(1);
    if (history) throw new PaymentPlanError(409,"للعقد استحقاقات سابقة؛ لا يمكن استبدالها تلقائياً بجدول جديد");
    const [active] = await tx.select().from(contractPaymentPlansTable).where(and(eq(contractPaymentPlansTable.contractId,contractId),eq(contractPaymentPlansTable.status,"approved"))).limit(1);
    const agreement = paymentAgreement(contract,active);
    if (JSON.stringify(active?.recognitionSnapshot??null)!==JSON.stringify(latest.recognitionSnapshot??null)) throw new PaymentPlanError(409,"تغيّر ملحق العقد؛ أعد حفظ المسودة");
    if (agreement.total !== latest.total || agreement.totalILS !== latest.totalILS ||
        agreement.currency !== latest.currency || Number(agreement.exchangeRate) !== Number(latest.exchangeRate)) {
      throw new PaymentPlanError(409,"بيانات العقد تغيّرت؛ احفظ مسودة جديدة قبل الاعتماد");
    }
    const rows = await tx.select().from(contractPaymentInstallmentsTable)
      .where(eq(contractPaymentInstallmentsTable.planId,latest.id)).orderBy(asc(contractPaymentInstallmentsTable.position));
    try { validatePaymentPlan({...agreement,rows,requireComplete:true}); }
    catch { throw new PaymentPlanError(400,"مجموع الدفعات وتواريخها يجب أن يطابق كامل العقد"); }
    // Supersede the old approved plan only in the same successful transaction.
    await tx.update(contractPaymentPlansTable).set({status:"superseded"}).where(and(eq(contractPaymentPlansTable.contractId,contractId),eq(contractPaymentPlansTable.status,"approved")));
    const [plan] = await tx.update(contractPaymentPlansTable).set({status:"approved"}).where(eq(contractPaymentPlansTable.id,latest.id)).returning();
    // Verify the entire recognition crosswalk before committing the approval.
    try { await approvedPaymentSchedule(tx,contract); }
    catch { throw new PaymentPlanError(400,"تعذر مطابقة جدول الدفعات مع قيمة العقد وفتراته المحاسبية"); }
    await logAction(user,"UPDATE","contract_payment_plan",plan.id,JSON.stringify({contractId,revision:plan.revision,status:"approved"}),tx);
    return {plan,alreadyApproved:false};
  });
}
