import { Router } from "express";
import { db, contractsTable, tenantsTable, unitsTable, contractPaymentPlansTable, contractPaymentInstallmentsTable, chargeAdjustmentsTable, rentChargesTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { generateContractNumber } from "../lib/vouchers";
import { syncUnitStatus } from "../lib/occupancy";
import { validateBody } from "../lib/validate";
import { CreateContractBody, UpdateContractBody } from "@workspace/api-zod";
import { contractChargeSchedule, lockTenantReceivables, approvedPaymentSchedule } from "../lib/receivables";
import { paymentAgreement, PaymentPlanError } from "../lib/paymentPlanStore";
import { validatePaymentPlan, type PaymentPlanRow } from "../lib/paymentPlan";
import { listContracts } from "../lib/listQueries";

const router = Router();

router.get("/contracts", authMiddleware, async (_req, res): Promise<void> => {
  res.json(await listContracts());
});

router.post(["/contracts","/contracts/with-payment-plan"], authMiddleware, validateBody(CreateContractBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const { tenantId, unitId, startDate, endDate, rentAmount, currency, exchangeRate, paymentFrequency, rentBasis, notes, depositAmount, paymentCount, additionalTerms, paymentMethod } = req.body;
  const initialRows: PaymentPlanRow[]|undefined=req.body.initialPaymentRows;
  if(req.path==="/contracts/with-payment-plan"&&!initialRows){res.status(400).json({error:"جدول الدفعات مطلوب"});return;}
  if(initialRows){
    const validDay=(d:string)=>typeof d==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
    if(!validDay(startDate)||!validDay(endDate)||startDate>endDate||Date.parse(endDate)-Date.parse(startDate)>18261*86400000||rentBasis!=="annual"||paymentFrequency!=="monthly"||paymentCount!=null||!Number.isFinite(Number(exchangeRate??1))||Number(exchangeRate??1)<=0){res.status(400).json({error:"راجع إجمالي العقد ومدته وسعر الصرف؛ يجب أن يكون أساس الاعتراف شهرياً دون حد للدفعات"});return;}
    try{validatePaymentPlan({total:rentAmount,startDate,endDate,rows:initialRows,requireComplete:true});}catch{res.status(400).json({error:"يجب أن يطابق مجموع الدفعات كامل قيمة العقد وأن تقع التواريخ ضمن مدته"});return;}
  }
  if (!tenantId || !unitId || !startDate || !endDate || rentAmount == null || !currency) {
    res.status(400).json({ error: "Missing required fields" });
    return;
  }
  // Referential integrity: reject contracts that reference a non-existent tenant or unit.
  const [tenantRef] = await db.select({ id: tenantsTable.id }).from(tenantsTable).where(eq(tenantsTable.id, Number(tenantId)));
  if (!tenantRef) { res.status(400).json({ error: "Tenant not found" }); return; }
  const [unitRef] = await db.select({ id: unitsTable.id }).from(unitsTable).where(eq(unitsTable.id, Number(unitId)));
  if (!unitRef) { res.status(400).json({ error: "Unit not found" }); return; }
  if (String(startDate) > String(endDate)) {
    res.status(400).json({ error: "تاريخ بداية العقد يجب أن يسبق تاريخ انتهائه أو يساويه" });
    return;
  }
  // Allow future contracts for occupied units, but never allow overlapping
  // lease periods for the same unit. Terminated contracts do not block reuse.
  const unitContracts = await db.select({
    id: contractsTable.id,
    startDate: contractsTable.startDate,
    endDate: contractsTable.endDate,
    status: contractsTable.status,
  }).from(contractsTable).where(eq(contractsTable.unitId, Number(unitId)));
  const overlapping = unitContracts.find(c =>
    c.status !== "terminated" &&
    String(c.startDate) <= String(endDate) &&
    String(c.endDate) >= String(startDate)
  );
  if (overlapping) {
    res.status(409).json({ error: "لا يمكن إضافة العقد: توجد مدة عقد أخرى متداخلة لهذه الوحدة. اختر تاريخ بداية بعد انتهاء العقد الحالي." });
    return;
  }
  const rate = Number(exchangeRate ?? 1);
  const amountILS = Number(rentAmount) * rate;
  // Atomically generate contract number + insert + sync unit occupancy in one
  // transaction, so the unit can never be left in a stale occupancy state.
  const contract = await db.transaction(async (tx) => {
    await tx.select({id:unitsTable.id}).from(unitsTable).where(eq(unitsTable.id,Number(unitId))).for("update");
    const concurrent=await tx.select().from(contractsTable).where(eq(contractsTable.unitId,Number(unitId)));
    if(concurrent.some(c=>c.status!=="terminated"&&c.startDate<=endDate&&c.endDate>=startDate))throw Object.assign(new Error("تداخل مدة العقد مع عقد آخر للوحدة"),{status:409,expose:true});
    const contractNumber = await generateContractNumber(tx);
    const [inserted] = await tx.insert(contractsTable).values({
      contractNumber, tenantId: Number(tenantId), unitId: Number(unitId), startDate, endDate,
      rentAmount: String(rentAmount), currency, exchangeRate: String(rate),
      rentAmountILS: String(amountILS), paymentFrequency: paymentFrequency ?? "monthly",
      // Defaults to per_period: an omitted basis must never silently turn a
      // period rent into a yearly one, or the other way round.
      rentBasis: rentBasis ?? "per_period",
      status: "active", notes: notes ?? null,
      depositAmount: depositAmount != null ? String(depositAmount) : null,
      paymentCount: paymentCount != null ? Number(paymentCount) : null,
      additionalTerms: additionalTerms ?? null,
      paymentMethod: paymentMethod ?? null,
    }).returning();
    if(initialRows){
      // All writes roll back together if the agreement or recognition crosswalk is invalid.
      const agreement=paymentAgreement(inserted);
      const rows=validatePaymentPlan({...agreement,rows:[...initialRows].sort((a,b)=>a.dueDate.localeCompare(b.dueDate)),requireComplete:true}).rows;
      const [plan]=await tx.insert(contractPaymentPlansTable).values({contractId:inserted.id,revision:1,status:"approved",currency:agreement.currency,exchangeRate:agreement.exchangeRate,total:agreement.total,totalILS:agreement.totalILS,createdBy:user.userId}).returning();
      await tx.insert(contractPaymentInstallmentsTable).values(rows.map((row,i)=>({planId:plan.id,position:i+1,dueDate:row.dueDate,amount:(row.amountCents/100).toFixed(2),paymentMethod:row.paymentMethod??null,paymentDetails:row.paymentDetails??null})));
      try{await approvedPaymentSchedule(tx,inserted);}catch{throw new PaymentPlanError(400,"تعذر مطابقة الدفعات مع الفترات المحاسبية");}
      await logAction(user,"CREATE","contract_payment_plan",plan.id,JSON.stringify({contractId:inserted.id,revision:1,status:"approved",source:"unified_contract"}),tx);
    }
    await syncUnitStatus(tx, Number(unitId));
    await logAction(user, "CREATE", "contract", inserted.id, undefined, tx);
    return inserted;
  });
  res.status(201).json({ ...contract, rentAmount: Number(contract.rentAmount), exchangeRate: Number(contract.exchangeRate), rentAmountILS: Number(contract.rentAmountILS), depositAmount: contract.depositAmount != null ? Number(contract.depositAmount) : null, tenantName: "", unitNumber: "" });
});

/**
 * What generation WOULD charge for a draft contract — the periods and the
 * amount of each — computed, not stored. Registered before "/contracts/:id" so
 * the literal path wins over the parameter.
 *
 * This exists so the contract form can show the per-period amount while it is
 * being typed WITHOUT a second copy of the division rule living in the client.
 * A contract was entered with the year's rent where the system expected the
 * month's, and nothing on the screen contradicted it; the only reliable way to
 * contradict it is to show what the server itself will do. Re-deriving that in
 * the browser would just move the disagreement, which is the bug, not the fix.
 */
router.get("/contracts/charge-schedule", authMiddleware, async (req, res): Promise<void> => {
  const q = req.query as Record<string, string | undefined>;
  const startDate = q.startDate ?? "";
  const endDate = q.endDate ?? "";
  const rentAmountILS = Number(q.rentAmountILS ?? 0);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    res.status(400).json({ error: "startDate و endDate مطلوبان بالصيغة YYYY-MM-DD" });
    return;
  }
  if (!Number.isFinite(rentAmountILS) || rentAmountILS < 0) {
    res.status(400).json({ error: "rentAmountILS غير صالح" });
    return;
  }
  const paymentCount = q.paymentCount != null && q.paymentCount !== "" ? Number(q.paymentCount) : null;
  const periods = contractChargeSchedule({
    startDate,
    endDate,
    rentAmountILS,
    paymentFrequency: q.paymentFrequency ?? "monthly",
    paymentCount: paymentCount != null && Number.isFinite(paymentCount) ? paymentCount : null,
    rentBasis: q.rentBasis ?? "per_period",
  }, endDate);
  res.json({
    periods,
    totalPeriods: periods.length,
    totalILS: Math.round(periods.reduce((s, p) => s + p.amountILS, 0) * 100) / 100,
  });
});

router.get("/contracts/:id", authMiddleware, async (req, res): Promise<void> => {
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const [contract] = await listContracts(id);
  if (!contract) { res.status(404).json({ error: "Contract not found" }); return; }
  res.json(contract);
});

router.patch("/contracts/:id", authMiddleware, validateBody(UpdateContractBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const { startDate, endDate, rentAmount, currency, exchangeRate, paymentFrequency, rentBasis, status, notes, depositAmount, paymentCount, additionalTerms, paymentMethod } = req.body;
  // Fetch existing to get current rentAmount / exchangeRate for ILS recomputation
  const [existing] = await db.select().from(contractsTable).where(eq(contractsTable.id, id));
  if (!existing) { res.status(404).json({ error: "Contract not found" }); return; }

  // Re-validate the lease period whenever a change could affect it: the POST
  // overlap guard only protects contract creation, so editing the dates or
  // reviving a terminated contract into "active" must re-check here too —
  // otherwise two active contracts can end up double-booking the same unit.
  const effectiveStart = startDate ?? existing.startDate;
  const effectiveEnd = endDate ?? existing.endDate;
  const effectiveStatus = status ?? existing.status;
  if (String(effectiveStart) > String(effectiveEnd)) {
    res.status(400).json({ error: "تاريخ بداية العقد يجب أن يسبق تاريخ انتهائه أو يساويه" });
    return;
  }
  if (effectiveStatus !== "terminated") {
    const unitContracts = await db.select({
      id: contractsTable.id,
      startDate: contractsTable.startDate,
      endDate: contractsTable.endDate,
      status: contractsTable.status,
    }).from(contractsTable).where(eq(contractsTable.unitId, existing.unitId));
    const overlapping = unitContracts.find(c =>
      c.id !== id &&
      c.status !== "terminated" &&
      String(c.startDate) <= String(effectiveEnd) &&
      String(c.endDate) >= String(effectiveStart)
    );
    if (overlapping) {
      res.status(409).json({ error: "لا يمكن حفظ التعديل: التواريخ الجديدة تتداخل مع مدة عقد آخر نشط لهذه الوحدة." });
      return;
    }
  }

  const updates: Record<string, unknown> = {};
  if (startDate != null) updates.startDate = startDate;
  if (endDate != null) updates.endDate = endDate;
  if (rentAmount != null) updates.rentAmount = String(rentAmount);
  if (currency != null) updates.currency = currency;
  if (exchangeRate != null) updates.exchangeRate = String(exchangeRate);
  if (paymentFrequency != null) updates.paymentFrequency = paymentFrequency;
  if (rentBasis != null) updates.rentBasis = rentBasis;
  if (status != null) updates.status = status;
  if (notes !== undefined) updates.notes = notes;
  if (depositAmount !== undefined) updates.depositAmount = depositAmount != null ? String(depositAmount) : null;
  if (paymentCount !== undefined) updates.paymentCount = paymentCount != null ? Number(paymentCount) : null;
  if (additionalTerms !== undefined) updates.additionalTerms = additionalTerms;
  if (paymentMethod !== undefined) updates.paymentMethod = paymentMethod;
  // Recompute rentAmountILS whenever either component changes (use existing value for the unchanged one)
  if (rentAmount != null || exchangeRate != null) {
    const effectiveRent = rentAmount != null ? Number(rentAmount) : Number(existing.rentAmount);
    const effectiveRate = exchangeRate != null ? Number(exchangeRate) : Number(existing.exchangeRate);
    updates.rentAmountILS = String(effectiveRent * effectiveRate);
  }
  // Update + re-derive unit occupancy atomically: a status change to/from
  // "active" (e.g. terminating a contract) must flip the unit in the same step.
  const contract = await db.transaction(async (tx) => {
    await lockTenantReceivables(tx,existing.tenantId);
    const [current] = await tx.select().from(contractsTable).where(eq(contractsTable.id,id)).for("update");
    if (!current) return null;
    await tx.select({id:unitsTable.id}).from(unitsTable).where(eq(unitsTable.id,current.unitId)).for("update");
    const actualStart=startDate??current.startDate,actualEnd=endDate??current.endDate,actualStatus=status??current.status;
    const concurrent=await tx.select().from(contractsTable).where(eq(contractsTable.unitId,current.unitId));
    if(actualStart>actualEnd||actualStatus!=="terminated"&&concurrent.some(c=>c.id!==id&&c.status!=="terminated"&&c.startDate<=actualEnd&&c.endDate>=actualStart))throw Object.assign(new Error("تداخل مدة العقد مع عقد آخر للوحدة أو تاريخ غير صالح"),{status:409,expose:true});
    const [approved] = await tx.select({id:contractPaymentPlansTable.id}).from(contractPaymentPlansTable).where(and(
      eq(contractPaymentPlansTable.contractId,id),eq(contractPaymentPlansTable.status,"approved"),
    ));
    const [adjusted] = await tx.select({id:chargeAdjustmentsTable.id}).from(chargeAdjustmentsTable).innerJoin(rentChargesTable,eq(rentChargesTable.id,chargeAdjustmentsTable.chargeId)).where(eq(rentChargesTable.contractId,id)).limit(1);
    const [issuedHistory]=await tx.select({id:rentChargesTable.id}).from(rentChargesTable).where(eq(rentChargesTable.contractId,id)).limit(1);
    if (approved || adjusted || issuedHistory) {
      // Keep the recognition basis fixed until a dedicated, audited adjustment
      // procedure can revise the schedule. Allow notes/status/attachments.
      const frozen = ["startDate","endDate","rentAmount","currency","exchangeRate","rentAmountILS","paymentFrequency","rentBasis","paymentCount"] as const;
      for (const field of frozen) {
        if (!(field in updates)) continue;
        const proposed = updates[field];
        const actual = current[field];
        const numeric = ["rentAmount","exchangeRate","rentAmountILS","paymentCount"].includes(field);
        if (proposed == null ? actual != null : actual == null || (numeric ? Number(proposed)!==Number(actual) : String(proposed)!==String(actual))) {
          throw Object.assign(new Error("للعقد جدول معتمد أو استحقاقات سابقة؛ استخدم ملحق القيمة والمدة أو إعادة الجدولة"),{status:409,expose:true});
        }
      }
    }
    const [updated] = await tx.update(contractsTable).set(updates).where(eq(contractsTable.id, id)).returning();
    if (updated) {
      await syncUnitStatus(tx, updated.unitId);
      await logAction(user, "UPDATE", "contract", updated.id, undefined, tx);
    }
    return updated ?? null;
  });
  if (!contract) { res.status(404).json({ error: "Contract not found" }); return; }
  res.json({ ...contract, rentAmount: Number(contract.rentAmount), exchangeRate: Number(contract.exchangeRate), rentAmountILS: Number(contract.rentAmountILS), depositAmount: contract.depositAmount != null ? Number(contract.depositAmount) : null });
});

router.delete("/contracts/:id", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  // Delete + re-derive unit occupancy atomically. Re-deriving (rather than
  // blindly setting "vacant") keeps the unit "occupied" when ANOTHER active
  // contract still references it, and preserves a manual "maintenance" hold.
  const contract = await db.transaction(async (tx) => {
    const [deleted] = await tx.delete(contractsTable).where(eq(contractsTable.id, id)).returning();
    if (deleted) {
      await syncUnitStatus(tx, deleted.unitId);
      await logAction(user, "DELETE", "contract", deleted.id, undefined, tx);
    }
    return deleted ?? null;
  });
  if (!contract) { res.status(404).json({ error: "Contract not found" }); return; }
  res.sendStatus(204);
});

export default router;
