import { Router } from "express";
import { db, rentChargesTable, contractsTable, tenantsTable, settingsTable, chargeAdjustmentsTable, contractPaymentInstallmentsTable, contractPaymentPlansTable } from "@workspace/db";
import { and, eq, sql, asc, inArray } from "drizzle-orm";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { validateBody } from "../lib/validate";
import { resolveGenerationRange } from "../lib/generationRange";
import { applyChargeAdjustment, listChargeAdjustments } from "../lib/chargeAdjustmentStore";
import { GenerateRentChargesBody, UpdateRentChargeBody } from "@workspace/api-zod";
import { generateChargesForContract, approvedPaymentSchedule, tenantAmountDueILS, computeLateFees, applyLateFees, reconcileTenantCredit, lockTenantReceivables, type LateFeePolicy } from "../lib/receivables";
import { syncChargeLedger, syncManualInstallmentLedger, clearChargeLedger } from "../lib/chargeLedger";

const today = () => new Date().toISOString().slice(0, 10);

/** Read the late-fee policy from settings (defaults: disabled). */
async function readLateFeePolicy(): Promise<LateFeePolicy> {
  const [s] = await db.select().from(settingsTable);
  return {
    enabled: s?.lateFeeEnabled === "true",
    graceDays: Number(s?.lateFeeGraceDays ?? 0),
    mode: (s?.lateFeeMode === "flat" ? "flat" : "percent"),
    rate: Number(s?.lateFeeRate ?? 0),
  };
}

const router = Router();

const shape = (c: typeof rentChargesTable.$inferSelect, tenantName: string | null = null) => ({
  ...c, amountILS: Number(c.amountILS), allocatedILS: Number(c.allocatedILS), tenantName,
});

/** List rent charges, optionally filtered by tenant and/or contract. */
router.get("/rent-charges", authMiddleware, async (req, res): Promise<void> => {
  const conds = [];
  if (req.query.tenantId) conds.push(eq(rentChargesTable.tenantId, parseInt(req.query.tenantId as string, 10)));
  if (req.query.contractId) conds.push(eq(rentChargesTable.contractId, parseInt(req.query.contractId as string, 10)));
  const rows = await db.select({charge:rentChargesTable,hasAdjustments:sql<boolean>`exists(select 1 from ${chargeAdjustmentsTable} a where a.charge_id="rent_charges"."id")`}).from(rentChargesTable)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(rentChargesTable.dueDate), asc(rentChargesTable.id));
  const tenants = await db.select({ id: tenantsTable.id, name: tenantsTable.name }).from(tenantsTable);
  const nameOf = Object.fromEntries(tenants.map((t) => [t.id, t.name]));
  res.json(rows.map(({charge:c,hasAdjustments}) => ({...shape(c, nameOf[c.tenantId] ?? null),hasAdjustments})));
});

/** Tenant receivables summary: total amount still due. */
router.get("/rent-charges/summary", authMiddleware, async (req, res): Promise<void> => {
  const tenantId = parseInt(req.query.tenantId as string, 10);
  if (!tenantId) { res.status(400).json({ error: "tenantId is required" }); return; }
  res.json({ tenantId, amountDueILS: await tenantAmountDueILS(db, tenantId) });
});

/** Generate rent charges for a contract up to a date (idempotent). */
router.post("/rent-charges/generate", authMiddleware, validateBody(GenerateRentChargesBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const contractId = Number(req.body.contractId);
  const [contract] = await db.select().from(contractsTable).where(eq(contractsTable.id, contractId));
  if (!contract) { res.status(404).json({ error: "Contract not found" }); return; }

  const created = await db.transaction(async (tx) => {
    // Serializes against any other write that can touch this tenant's open
    // charges / allocations (a receipt being saved, a cheque clearing or
    // bouncing, another generate call for a different contract of the same
    // tenant) — required for reconcileTenantCredit below to be race-free.
    await lockTenantReceivables(tx, contract.tenantId);
    const [current] = await tx.select().from(contractsTable).where(eq(contractsTable.id, contractId)).for("update");
    if (!current) throw Object.assign(new Error("العقد غير موجود"),{status:404,expose:true});
    if (current.tenantId !== contract.tenantId) throw Object.assign(new Error("تغيّر المستأجر المرتبط بالعقد؛ أعد المحاولة"),{status:409,expose:true});
    const manual = await approvedPaymentSchedule(tx,current);
    const {fromDate,upToDate} = resolveGenerationRange(current, req.body);
    const rows = await generateChargesForContract(tx,current,upToDate,user.userId,fromDate);
    // Post the accrual entry (DR income / CR receivable) for each new charge.
    for (const row of rows) {
      const params = { chargeId: row.id, tenantId: row.tenantId, amountILS: row.amountILS, txnDate: row.dueDate, status: row.status, kind: row.kind, createdBy: user.userId };
      if (row.paymentInstallmentId != null && manual) {
        await syncManualInstallmentLedger(tx,params,manual.slices.filter(s=>s.installmentId===manual.installments.find(p=>(p.carriedInstallmentId??p.id)===row.paymentInstallmentId)?.id));
      } else await syncChargeLedger(tx,params);
    }
    // Charge issuance stays a manual decision, but once a charge exists, money
    // the tenant already paid before it existed to absorb — e.g. a cash
    // deposit or a cleared cheque with no open charge yet — settles it now,
    // instead of sitting as an unnoticed credit until staff re-check the
    // account. No-op if there is no such leftover credit.
    await reconcileTenantCredit(tx, contract.tenantId);
    if (rows.length === 0) return rows;
    await logAction(user, "CREATE", "rent_charge", contractId, undefined, tx);
    // Re-read: reconciliation may have just settled some of these in place.
    return await tx.select().from(rentChargesTable).where(inArray(rentChargesTable.id, rows.map((r) => r.id))).orderBy(asc(rentChargesTable.dueDate));
  });
  res.status(201).json(created.map((c) => shape(c)));
});

/** Preview late fees that would be applied as of a date (read-only). */
router.get("/rent-charges/late-fees/preview", authMiddleware, async (req, res): Promise<void> => {
  const asOf = typeof req.query.asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf) ? req.query.asOf : today();
  const policy = await readLateFeePolicy();
  const candidates = await computeLateFees(db, policy, asOf);
  res.json({ asOf, policy, candidates, count: candidates.length, totalFeeILS: candidates.reduce((s, c) => s + c.feeILS, 0) });
});

/** Apply late fees as of a date: insert late-fee charges + post their ledger accrual. */
router.post("/rent-charges/late-fees/apply", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const asOf = typeof req.body?.asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.body.asOf) ? req.body.asOf : today();
  const policy = await readLateFeePolicy();
  if (!policy.enabled) { res.status(400).json({ error: "رسوم التأخير غير مفعّلة في الإعدادات" }); return; }
  const created = await db.transaction(async (tx) => {
    const rows = await applyLateFees(tx, policy, asOf, user.userId);
    for (const row of rows) {
      await syncChargeLedger(tx, { chargeId: row.id, tenantId: row.tenantId, amountILS: row.amountILS, txnDate: row.dueDate, status: row.status, kind: row.kind, createdBy: user.userId });
    }
    // A fresh late-fee charge is itself a newly generated charge — reconcile
    // per affected tenant too (sorted, so concurrent sweeps touching the same
    // two tenants always lock them in the same order). Ascending sort avoids
    // a lock-ordering deadlock against another transaction doing the same.
    for (const tid of [...new Set(rows.map((r) => r.tenantId))].sort((a, b) => a - b)) {
      await lockTenantReceivables(tx, tid);
      await reconcileTenantCredit(tx, tid);
    }
    if (rows.length === 0) return rows;
    await logAction(user, "CREATE", "rent_charge", undefined, undefined, tx);
    return await tx.select().from(rentChargesTable).where(inArray(rentChargesTable.id, rows.map((r) => r.id)));
  });
  res.status(201).json({ asOf, count: created.length, totalFeeILS: created.reduce((s, c) => s + Number(c.amountILS), 0), created: created.map((c) => shape(c)) });
});

/** Adjust a charge's amount / due date / notes (corrects a data-entry mistake). */
/** Dated financial changes, separate from receipts and expenses. */
router.get("/rent-charges/:id/adjustments",authMiddleware,async(req,res):Promise<void>=>{
  const id=Number(req.params.id);
  if(!/^[1-9]\d*$/.test(String(req.params.id))||!Number.isSafeInteger(id)||id>2147483647){res.status(400).json({error:"رقم الاستحقاق غير صالح"});return;}
  res.json(await listChargeAdjustments(id));
});
router.post("/rent-charges/:id/adjustments",authMiddleware,async(req,res):Promise<void>=>{
  const id=Number(req.params.id), body=req.body;
  const user=(req as typeof req & {user:JwtPayload}).user;
  if(!/^[1-9]\d*$/.test(String(req.params.id))||!Number.isSafeInteger(id)||id>2147483647||!body||
    typeof body.requestKey!=="string"||!/^[a-zA-Z0-9-]{16,80}$/.test(body.requestKey)||
    typeof body.reason!=="string"||!body.reason.trim()||body.reason.trim().length>1000||
    typeof body.effectiveDate!=="string"||!Number.isSafeInteger(body.deltaCents)||body.deltaCents===0||
    !Number.isSafeInteger(body.expectedAmountCents)||!Number.isSafeInteger(body.expectedAllocatedCents)){
      res.status(400).json({error:"بيانات التعديل المالي غير صالحة"});return;
  }
  const result=await applyChargeAdjustment(id,body,user);
  res.status(result.alreadyApplied?200:201).json(result);
});
router.patch("/rent-charges/:id", authMiddleware, validateBody(UpdateRentChargeBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const updated = await db.transaction(async (tx) => {
    const [pre] = await tx.select({ tenantId: rentChargesTable.tenantId }).from(rentChargesTable).where(eq(rentChargesTable.id, id));
    if (!pre) return null;
    // Serializes against reconcileTenantCredit and the FIFO allocators, which
    // also read-then-write this same charge's allocatedILS/status for this
    // tenant — then re-read, so the decision below never acts on a value a
    // concurrent reconciliation already made stale between the lookup above
    // and the lock.
    await lockTenantReceivables(tx, pre.tenantId);
    const [existing] = await tx.select().from(rentChargesTable).where(eq(rentChargesTable.id, id));
    if (!existing) return null;
    const [adjusted] = await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,id)).limit(1);
    if(adjusted) throw Object.assign(new Error("استحقاق عليه تعديلات مالية موثقة؛ استخدم تعديلاً مالياً جديداً"),{status:409,expose:true});
    const [carried] = await tx.select({id:contractPaymentInstallmentsTable.id}).from(contractPaymentInstallmentsTable).innerJoin(contractPaymentPlansTable,eq(contractPaymentPlansTable.id,contractPaymentInstallmentsTable.planId)).where(and(eq(contractPaymentInstallmentsTable.carriedChargeId,id),eq(contractPaymentPlansTable.status,"approved"))).limit(1);
    if ((existing.paymentInstallmentId != null || carried) && existing.kind === "rent") {
      if (req.body.amountILS != null || req.body.dueDate != null) throw Object.assign(new Error("عدّل الدفعة من إجراءات الخصم أو إعادة الجدولة؛ لا يجوز تغيير استحقاق الجدول المعتمد مباشرة"),{status:409,expose:true});
      if (req.body.notes === undefined) return existing;
      const [row] = await tx.update(rentChargesTable).set({notes:req.body.notes??null}).where(eq(rentChargesTable.id,id)).returning();
      if (row) await logAction(user, "UPDATE", "rent_charge", id, undefined, tx);
      return row ?? null;
    }
    const updates: Record<string, unknown> = {};
    if (req.body.amountILS != null && Number(req.body.amountILS)<Number(existing.allocatedILS)) throw Object.assign(new Error("استخدم التعديل المالي لتخفيض مبلغ سبق سداده"),{status:409,expose:true});
    if (req.body.amountILS != null) updates.amountILS = String(req.body.amountILS);
    if (req.body.dueDate != null) updates.dueDate = req.body.dueDate;
    if (req.body.notes !== undefined) updates.notes = req.body.notes ?? null;
    // Recompute settled/open against the (possibly new) amount, unless cancelled.
    if (req.body.amountILS != null && existing.status !== "cancelled") {
      updates.status = Number(existing.allocatedILS) >= Number(req.body.amountILS) - 0.005 ? "settled" : "open";
    }
    const [row] = await tx.update(rentChargesTable).set(updates).where(eq(rentChargesTable.id, id)).returning();
    // Re-sync the accrual entry to the (possibly new) amount / due date / status.
    if (row) await syncChargeLedger(tx, { chargeId: row.id, tenantId: row.tenantId, amountILS: row.amountILS, txnDate: row.dueDate, status: row.status, kind: row.kind, createdBy: user.userId });
    if (row) await logAction(user, "UPDATE", "rent_charge", id, JSON.stringify({operation:"legacy_accrual_correction",before:{amountILS:existing.amountILS,dueDate:existing.dueDate,allocatedILS:existing.allocatedILS},after:{amountILS:row.amountILS,dueDate:row.dueDate,allocatedILS:row.allocatedILS},reason:req.body.notes??null}), tx);
    return row ?? null;
  });
  if (!updated) { res.status(404).json({ error: "Not found" }); return; }
  res.json(shape(updated));
});

/** Cancel a charge. Blocked while it still has allocated payments (unallocate first). */
router.post("/rent-charges/:id/cancel", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const result = await db.transaction(async (tx) => {
    const [pre] = await tx.select({ tenantId: rentChargesTable.tenantId }).from(rentChargesTable).where(eq(rentChargesTable.id, id));
    if (!pre) return { notFound: true as const };
    // Same race as the PATCH handler above: lock, then re-read, so a
    // concurrent reconciliation can't allocate credit to this charge in the
    // gap between our first lookup and the lock, unnoticed by the check below.
    await lockTenantReceivables(tx, pre.tenantId);
    const [existing] = await tx.select().from(rentChargesTable).where(eq(rentChargesTable.id, id));
    if (!existing) return { notFound: true as const };
    const [adjusted] = await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).where(eq(chargeAdjustmentsTable.chargeId,id)).limit(1);
    if(adjusted) throw Object.assign(new Error("استحقاق عليه تعديلات مالية موثقة؛ استخدم تعديلاً مالياً جديداً"),{status:409,expose:true});
    const [carried] = await tx.select({id:contractPaymentInstallmentsTable.id}).from(contractPaymentInstallmentsTable).innerJoin(contractPaymentPlansTable,eq(contractPaymentPlansTable.id,contractPaymentInstallmentsTable.planId)).where(and(eq(contractPaymentInstallmentsTable.carriedChargeId,id),eq(contractPaymentPlansTable.status,"approved"))).limit(1);
    if ((existing.paymentInstallmentId != null || carried) && existing.kind === "rent") throw Object.assign(new Error("لا يمكن إلغاء دفعة من جدول معتمد مباشرة"),{status:409,expose:true});
    if (Number(existing.allocatedILS) > 0.005) return { conflict: true as const };
    const [row] = await tx.update(rentChargesTable).set({ status: "cancelled" }).where(eq(rentChargesTable.id, id)).returning();
    await clearChargeLedger(tx, id); // reverse the accrual entry
    await logAction(user, "UPDATE", "rent_charge", id, undefined, tx);
    return { row };
  });
  if ("notFound" in result) { res.status(404).json({ error: "Not found" }); return; }
  if ("conflict" in result) { res.status(409).json({ error: "لا يمكن إلغاء استحقاق مرتبط بدفعات؛ ألغِ تخصيص السندات أولاً" }); return; }
  res.json(shape(result.row!));
});

export default router;
