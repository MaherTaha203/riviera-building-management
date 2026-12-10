import { Router } from "express";
import { db, chequesTable, tenantsTable, receiptVouchersTable, paymentVouchersTable, financialMovementsTable, installmentChequeLinksTable, chequeCollectionAttemptsTable, receiptContractSettlementsTable } from "@workspace/db";
import { eq, isNull, and, sql } from "drizzle-orm";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { applyBankDelta, chequeBankContribution } from "../lib/bank";
import { syncChequeLedger, clearChequeLedger } from "../lib/chequeLedger";
import { allocateReceiptFIFO, deallocateReceipt, lockTenantReceivables } from "../lib/receivables";
import { validateBody } from "../lib/validate";
import { generateReceiptVoucherNumber } from "../lib/vouchers";
import { validVoucherAmounts } from "../lib/voucherValidation";
import { validDate } from "../lib/reportRead";
import { collectionEvents, recordCollectionEvent } from "../lib/chequeCollectionService";
import type { AttemptEventType } from "../lib/chequeRetryPolicy";
import { CreateChequeBody, UpdateChequeBody, LegacyLinkChequeBody } from "@workspace/api-zod";

const router = Router();

/**
 * Whether a cheque's current fields mean it has settled a tenant receivable:
 * only a CLEARED incoming cheque that is linked to the receipt voucher it
 * originated from (freshly auto-created, or legacy-linked) — a standalone
 * cheque entered directly on this page (no tenant receivable to settle) never
 * qualifies, matching the pre-redesign behavior for those.
 */
function chequeSettlesReceivable(c: { type: string; status: string; tenantId: number | null; receiptVoucherId: number | null }): boolean {
  return c.type === "incoming" && c.status === "cleared" && c.tenantId != null && c.receiptVoucherId != null;
}

/** Shape a cheque row for the API: numeric coercion + the originating voucher's number, if linked. */
function shapeCheque(c: typeof chequesTable.$inferSelect, tenantName: string | null, voucherNumber: string | null) {
  return {
    ...c, amount: Number(c.amount), exchangeRate: Number(c.exchangeRate), amountILS: Number(c.amountILS),
    tenantName, voucherNumber,
  };
}

router.get("/cheques", authMiddleware, async (req, res): Promise<void> => {
  const typeFilter = req.query.type as string | undefined;
  let cheques;
  if (typeFilter) {
    cheques = await db.select().from(chequesTable).where(eq(chequesTable.type, typeFilter)).orderBy(chequesTable.dueDate);
  } else {
    cheques = await db.select().from(chequesTable).orderBy(chequesTable.dueDate);
  }
  const tenants = await db.select({ id: tenantsTable.id, name: tenantsTable.name }).from(tenantsTable);
  const tenantMap = Object.fromEntries(tenants.map(t => [t.id, t.name]));
  const receipts = await db.select({ id: receiptVouchersTable.id, voucherNumber: receiptVouchersTable.voucherNumber }).from(receiptVouchersTable);
  const payments = await db.select({ id: paymentVouchersTable.id, voucherNumber: paymentVouchersTable.voucherNumber }).from(paymentVouchersTable);
  const receiptNumberOf = Object.fromEntries(receipts.map(r => [r.id, r.voucherNumber]));
  const paymentNumberOf = Object.fromEntries(payments.map(p => [p.id, p.voucherNumber]));
  const links=await db.select().from(installmentChequeLinksTable);
  const installmentOf=new Map(links.map(l=>[l.chequeId,l.paymentInstallmentId]));
  const settlements=await db.select({receiptId:receiptContractSettlementsTable.receiptVoucherId,booked:receiptContractSettlementsTable.bookedAppliedILS}).from(receiptContractSettlementsTable);
  const actualOf=new Map(settlements.map(s=>[s.receiptId,Number(s.booked)]));
  res.json(cheques.map(c => ({...shapeCheque(
    c,
    c.tenantId ? tenantMap[c.tenantId] ?? null : null,
    c.receiptVoucherId ? receiptNumberOf[c.receiptVoucherId] ?? null : c.paymentVoucherId ? paymentNumberOf[c.paymentVoucherId] ?? null : null,
  ),paymentInstallmentId:installmentOf.get(c.id)??null,actualCollectedILS:c.receiptVoucherId==null?null:actualOf.get(c.receiptVoucherId)??null})));
});

/**
 * Legacy reconciliation — receipt/payment vouchers recorded as "cheque" before
 * this redesign shipped: they already credited the tenant / rent charges (or,
 * for a payment, nothing further was needed) but have no row here, so the
 * bank side of a cheque that has since actually cleared was never recorded.
 * Lists exactly those unlinked vouchers so staff can link each to a proper
 * cheque record (see POST /cheques/legacy-link).
 */
router.get("/cheques/legacy-unlinked", authMiddleware, async (_req, res): Promise<void> => {
  const tenants = await db.select({ id: tenantsTable.id, name: tenantsTable.name }).from(tenantsTable);
  const tenantMap = Object.fromEntries(tenants.map(t => [t.id, t.name]));
  const receipts = await db.select({
    id: receiptVouchersTable.id, voucherNumber: receiptVouchersTable.voucherNumber, date: receiptVouchersTable.date,
    payerName: receiptVouchersTable.payerName, tenantId: receiptVouchersTable.tenantId, amountILS: receiptVouchersTable.amountILS,
    chequeNumber: receiptVouchersTable.chequeNumber, bankName: receiptVouchersTable.bankName,
    chequeDate: receiptVouchersTable.chequeDate, dueDate: receiptVouchersTable.dueDate,
  }).from(receiptVouchersTable)
    .leftJoin(chequesTable, eq(chequesTable.receiptVoucherId, receiptVouchersTable.id))
    .where(and(eq(receiptVouchersTable.paymentMethod, "cheque"), isNull(chequesTable.id)))
    .orderBy(receiptVouchersTable.date);
  const payments = await db.select({
    id: paymentVouchersTable.id, voucherNumber: paymentVouchersTable.voucherNumber, date: paymentVouchersTable.date,
    beneficiaryName: paymentVouchersTable.beneficiaryName, amountILS: paymentVouchersTable.amountILS,
    chequeNumber: paymentVouchersTable.chequeNumber, bankName: paymentVouchersTable.bankName,
    chequeDate: paymentVouchersTable.chequeDate, dueDate: paymentVouchersTable.dueDate,
  }).from(paymentVouchersTable)
    .leftJoin(chequesTable, eq(chequesTable.paymentVoucherId, paymentVouchersTable.id))
    .where(and(eq(paymentVouchersTable.paymentMethod, "cheque"), isNull(chequesTable.id)))
    .orderBy(paymentVouchersTable.date);
  res.json({
    receipts: receipts.map(r => ({ ...r, voucherType: "receipt" as const, amountILS: Number(r.amountILS), tenantName: r.tenantId ? tenantMap[r.tenantId] ?? null : null })),
    payments: payments.map(p => ({ ...p, voucherType: "payment" as const, amountILS: Number(p.amountILS) })),
  });
});

/**
 * Link one legacy cheque-method voucher to a new, already-"cleared" cheque
 * row. Posts ONLY the bank-balance + ledger (cash-side) effect of the
 * clearing — the receivable side (tenant balance credit + rent-charge FIFO
 * allocation) was already recognized when the voucher was first saved, under
 * the pre-redesign flow, so re-running it here would double-count. Use this
 * only for a cheque that has genuinely already cleared at the bank; a legacy
 * cheque that is still physically outstanding needs a manual correcting entry
 * instead (reversing its original receivable credit), which this endpoint
 * deliberately does not attempt.
 */
router.post("/cheques/legacy-link", authMiddleware, validateBody(LegacyLinkChequeBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const voucherType = req.body.voucherType as "receipt" | "payment";
  const voucherId = Number(req.body.voucherId);
  const bankAccountIdBody = req.body.bankAccountId != null ? Number(req.body.bankAccountId) : null;

  const result = await db.transaction(async (tx) => {
    if (voucherType === "receipt") {
      const [v] = await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id, voucherId)).for("update");
      if (!v) return { kind: "notFound" as const };
      if (v.paymentMethod !== "cheque") return { kind: "badMethod" as const };
      const [already] = await tx.select({ id: chequesTable.id }).from(chequesTable).where(eq(chequesTable.receiptVoucherId, v.id));
      if (already) return { kind: "alreadyLinked" as const };
      if (!v.chequeNumber || !v.bankName || !v.chequeDate || !v.dueDate) return { kind: "missingFields" as const };
      const bankAccountId = bankAccountIdBody ?? v.bankAccountId;
      if (bankAccountId == null) return { kind: "noAccount" as const };
      const [inserted] = await tx.insert(chequesTable).values({
        chequeNumber: v.chequeNumber, type: "incoming", amount: v.amount, currency: v.currency,
        exchangeRate: v.exchangeRate, amountILS: v.amountILS, bankName: v.bankName,
        chequeDate: v.chequeDate, dueDate: v.dueDate, status: "cleared",
        drawerName: v.accountHolderName || v.payerName, tenantId: v.tenantId,
        bankAccountId, receiptVoucherId: v.id,
        notes: "شيك مرتبط رجعياً بسند قبض سابق — تم تحصيله فعلياً قبل اعتماد ربط الشيكات بالسندات",
      }).returning();
      await applyBankDelta(tx, { bankAccountId }, Number(inserted.amountILS));
      await syncChequeLedger(tx, {
        chequeId: inserted.id, type: inserted.type, status: inserted.status, amountILS: inserted.amountILS,
        bankAccountId: inserted.bankAccountId, txnDate: inserted.dueDate, tenantId: inserted.tenantId, createdBy: user.userId,
      });
      await logAction(user, "CREATE", "cheque", inserted.id, `ربط رجعي بسند قبض #${voucherId}`, tx);
      return { kind: "ok" as const, inserted };
    } else {
      const [v] = await tx.select().from(paymentVouchersTable).where(eq(paymentVouchersTable.id, voucherId)).for("update");
      if (!v) return { kind: "notFound" as const };
      if (v.paymentMethod !== "cheque") return { kind: "badMethod" as const };
      const [already] = await tx.select({ id: chequesTable.id }).from(chequesTable).where(eq(chequesTable.paymentVoucherId, v.id));
      if (already) return { kind: "alreadyLinked" as const };
      if (!v.chequeNumber || !v.bankName || !v.chequeDate || !v.dueDate) return { kind: "missingFields" as const };
      const bankAccountId = bankAccountIdBody ?? v.bankAccountId;
      if (bankAccountId == null) return { kind: "noAccount" as const };
      const [inserted] = await tx.insert(chequesTable).values({
        chequeNumber: v.chequeNumber, type: "outgoing", amount: v.amount, currency: v.currency,
        exchangeRate: v.exchangeRate, amountILS: v.amountILS, bankName: v.bankName,
        chequeDate: v.chequeDate, dueDate: v.dueDate, status: "cleared",
        drawerName: v.beneficiaryName, tenantId: null,
        bankAccountId, paymentVoucherId: v.id,
        notes: "شيك مرتبط رجعياً بسند صرف سابق — تم صرفه فعلياً قبل اعتماد ربط الشيكات بالسندات",
      }).returning();
      await applyBankDelta(tx, { bankAccountId }, -Number(inserted.amountILS));
      await syncChequeLedger(tx, {
        chequeId: inserted.id, type: inserted.type, status: inserted.status, amountILS: inserted.amountILS,
        bankAccountId: inserted.bankAccountId, txnDate: inserted.dueDate, tenantId: null, createdBy: user.userId,
      });
      await logAction(user, "CREATE", "cheque", inserted.id, `ربط رجعي بسند صرف #${voucherId}`, tx);
      return { kind: "ok" as const, inserted };
    }
  });

  if (result.kind === "notFound") { res.status(404).json({ error: "السند غير موجود" }); return; }
  if (result.kind === "badMethod") { res.status(400).json({ error: "السند ليس بطريقة دفع شيك" }); return; }
  if (result.kind === "alreadyLinked") { res.status(409).json({ error: "هذا السند مرتبط بشيك مسبقاً" }); return; }
  if (result.kind === "missingFields") { res.status(400).json({ error: "بيانات الشيك ناقصة على السند (رقم الشيك / البنك / التاريخ / الاستحقاق)" }); return; }
  if (result.kind === "noAccount") { res.status(400).json({ error: "اختر حساب التسوية (البنكي) لهذا الشيك" }); return; }
  res.status(201).json(shapeCheque(result.inserted, null, null));
});

router.post("/cheques", authMiddleware, validateBody(CreateChequeBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const { chequeNumber, type, amount, currency, exchangeRate, amountILS, bankName, chequeDate, dueDate, drawerName, tenantId, bankAccountId, notes } = req.body;
  if (!chequeNumber || !type || amount == null || !currency || !bankName || !chequeDate || !dueDate || !drawerName) {
    res.status(400).json({ error: "Missing required fields" });
    return;
  }
  // Created as "pending", so no bank movement yet — the balance only moves when
  // the cheque later clears (see PATCH). We just record the settlement account.
  const cheque = await db.transaction(async (tx) => {
    const [inserted] = await tx.insert(chequesTable).values({
      chequeNumber, type, amount: String(amount), currency, exchangeRate: String(exchangeRate ?? 1), amountILS: String(amountILS),
      bankName, chequeDate, dueDate, status: "pending", drawerName,
      tenantId: tenantId ? Number(tenantId) : null,
      bankAccountId: bankAccountId != null ? Number(bankAccountId) : null,
      notes: notes ?? null,
    }).returning();
    // Ledger dual-write (Phase 1): pending posts nothing; keeps the effect in sync.
    await syncChequeLedger(tx, {
      chequeId: inserted.id, type: inserted.type, status: inserted.status,
      amountILS: inserted.amountILS, bankAccountId: inserted.bankAccountId,
      txnDate: inserted.dueDate, tenantId: inserted.tenantId, createdBy: user.userId,
    });
    await logAction(user, "CREATE", "cheque", inserted.id, undefined, tx);
    return inserted;
  });
  res.status(201).json(shapeCheque(cheque, null, null));
});

router.get("/cheques/:id", authMiddleware, async (req, res): Promise<void> => {
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const [c] = await db.select().from(chequesTable).where(eq(chequesTable.id, id));
  if (!c) { res.status(404).json({ error: "Not found" }); return; }
  let tenantName: string | null = null;
  if (c.tenantId) {
    const [t] = await db.select({ name: tenantsTable.name }).from(tenantsTable).where(eq(tenantsTable.id, c.tenantId));
    tenantName = t?.name ?? null;
  }
  let voucherNumber: string | null = null;
  if (c.receiptVoucherId) {
    const [v] = await db.select({ voucherNumber: receiptVouchersTable.voucherNumber }).from(receiptVouchersTable).where(eq(receiptVouchersTable.id, c.receiptVoucherId));
    voucherNumber = v?.voucherNumber ?? null;
  } else if (c.paymentVoucherId) {
    const [v] = await db.select({ voucherNumber: paymentVouchersTable.voucherNumber }).from(paymentVouchersTable).where(eq(paymentVouchersTable.id, c.paymentVoucherId));
    voucherNumber = v?.voucherNumber ?? null;
  }
  res.json(shapeCheque(c, tenantName, voucherNumber));
});

// Explicitly document an already registered, pending incoming tenant cheque.
 // Preserve its identity and defer every monetary effect to the existing clear path.
router.post("/cheques/:id/receipt", authMiddleware, async (req,res): Promise<void> => {
  const user=(req as typeof req & {user:JwtPayload}).user;
  const id=Number(req.params.id), date=req.body?.date;
  if(!Number.isSafeInteger(id)||id<=0||!validDate(date)){
    res.status(400).json({error:"معرف الشيك أو تاريخ السند غير صحيح"});return;
  }
  const result=await db.transaction(async tx=>{
    // Same sequence lock as regular receipt creation; serialize duplicate checks.
    const voucherNumber=await generateReceiptVoucherNumber(tx);
    const [c]=await tx.select().from(chequesTable).where(eq(chequesTable.id,id)).for("update");
    if(!c)return {kind:"missing" as const};
    if(c.receiptVoucherId!=null)return {kind:"existing" as const,receiptVoucherId:c.receiptVoucherId};
    if(c.type!=="incoming"||c.status!=="pending"||c.tenantId==null||c.paymentVoucherId!=null)
      return {kind:"ineligible" as const};
    if(!validVoucherAmounts(c.amount,c.exchangeRate,c.amountILS))return {kind:"invalid" as const};
    await lockTenantReceivables(tx,c.tenantId);
    const [tenant]=await tx.select().from(tenantsTable).where(eq(tenantsTable.id,c.tenantId));
    if(!tenant)return {kind:"invalid" as const};
    // Any historical posting requires manual reconciliation rather than rewriting history.
    const [posted]=await tx.select({id:financialMovementsTable.id}).from(financialMovementsTable).where(and(eq(financialMovementsTable.sourceType,"cheque"),eq(financialMovementsTable.sourceId,c.id))).limit(1);
    const [duplicate]=await tx.select({id:receiptVouchersTable.id}).from(receiptVouchersTable).where(and(eq(receiptVouchersTable.tenantId,c.tenantId),eq(receiptVouchersTable.paymentMethod,"cheque"),sql`lower(trim(${receiptVouchersTable.chequeNumber}))=lower(trim(${c.chequeNumber}))`,sql`lower(trim(${receiptVouchersTable.bankName}))=lower(trim(${c.bankName}))`)).limit(1);
    if(posted||duplicate)return {kind:"review" as const};
    const [v]=await tx.insert(receiptVouchersTable).values({
      voucherNumber,date,payerName:tenant.name,tenantId:c.tenantId,contractId:null,
      amount:c.amount,currency:c.currency,exchangeRate:c.exchangeRate,amountILS:c.amountILS,
      paymentMethod:"cheque",bankAccountId:c.bankAccountId,chequeNumber:c.chequeNumber,bankName:c.bankName,
      chequeDate:c.chequeDate,dueDate:c.dueDate,accountHolderName:c.drawerName,
      previousBalance:null,newBalance:null,notes:"سند مرتبط بالشيك المسجل #"+c.id
    }).returning();
    await tx.update(chequesTable).set({receiptVoucherId:v.id}).where(eq(chequesTable.id,c.id));
    await logAction(user,"CREATE","receipt_voucher",v.id,"ربط شيك معلق قائم #"+c.id,tx);
    await logAction(user,"UPDATE","cheque",c.id,"ربط بسند قبض #"+v.id,tx);
    return {kind:"created" as const,receiptVoucherId:v.id};
  });
  if(result.kind==="missing"){res.status(404).json({error:"الشيك غير موجود"});return;}
  if(result.kind==="invalid"){res.status(400).json({error:"راجع بيانات المستأجر والمبالغ"});return;}
  if(result.kind==="ineligible"||result.kind==="review"){res.status(409).json({error:"يتطلب الشيك مراجعة الارتباط والحركات السابقة قبل إنشاء سند"});return;}
  if(result.kind==="created"||result.kind==="existing")res.status(result.kind==="created"?201:200).json({receiptVoucherId:result.receiptVoucherId});
});

router.get("/cheques/:id/collection-events",authMiddleware,async(req,res):Promise<void>=>{
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<=0||id>2147483647){res.status(400).json({error:"معرف الشيك غير صالح"});return;}
  res.json(await collectionEvents(id));
});
router.post("/cheques/:id/collection-events",authMiddleware,async(req,res):Promise<void>=>{
  const id=Number(req.params.id),b=req.body;
  const positive=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0&&n<=2147483647;
  if(!positive(id)||!b||!positive(b.attemptNumber)||!["requested","presented","cleared","bounced","returned","cancelled","retired"].includes(b.eventType)||!validDate(b.eventDate)||typeof b.requestKey!=="string"||!b.requestKey.trim()||b.requestKey.length>120||typeof b.reason!=="string"||!b.reason.trim()||b.reason.length>1000||(b.bankAccountId!=null&&!positive(b.bankAccountId))){
    res.status(400).json({error:"بيانات محاولة التحصيل غير صالحة"});return;
  }
  const result=await recordCollectionEvent(id,{attemptNumber:b.attemptNumber,eventType:b.eventType as AttemptEventType,eventDate:b.eventDate,requestKey:b.requestKey.trim(),reason:b.reason.trim(),bankAccountId:b.bankAccountId??null,actualBookedCents:b.actualBookedCents??null},(req as typeof req&{user:JwtPayload}).user);
  res.status(result.duplicate?200:201).json(result);
});

router.patch("/cheques/:id", authMiddleware, validateBody(UpdateChequeBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const {
    status, notes, dueDate, bankAccountId,
    chequeNumber, type, amount, currency, exchangeRate, amountILS: amountILSBody,
    bankName, chequeDate, drawerName, tenantId,
  } = req.body;

  // A cheque is fully editable (to correct data-entry mistakes) — UNLESS it is
  // linked to the receipt/payment voucher that created it, in which case the
  // voucher is the single source of truth for WHAT was paid and TO/BY WHOM:
  // amount, currency, type, and tenant must be corrected there (editing them
  // here instead would let the voucher and its cheque silently drift apart —
  // the exact class of bug this redesign exists to close). Status, the
  // settlement bank account, and the physical cheque's own details (number,
  // drawer's bank, dates, notes) remain editable here either way, since those
  // are this page's job: tracking the physical instrument's lifecycle.
  const c = await db.transaction(async (tx) => {
    // Same lock order as voucher edits: originating voucher, then cheque, then tenant.
    const [link] = await tx.select({ receiptVoucherId: chequesTable.receiptVoucherId, paymentVoucherId: chequesTable.paymentVoucherId }).from(chequesTable).where(eq(chequesTable.id, id));
    if (!link) return { kind: "notFound" as const };
    if (link.receiptVoucherId != null) {
      await tx.select({ id: receiptVouchersTable.id }).from(receiptVouchersTable).where(eq(receiptVouchersTable.id, link.receiptVoucherId)).for("update");
    } else if (link.paymentVoucherId != null) {
      await tx.select({ id: paymentVouchersTable.id }).from(paymentVouchersTable).where(eq(paymentVouchersTable.id, link.paymentVoucherId)).for("update");
    }
    const [existing] = await tx.select().from(chequesTable).where(eq(chequesTable.id, id)).for("update");
    if (!existing) return { kind: "notFound" as const };

    const [installmentLink]=await tx.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,id));
    if(installmentLink){
      // Until dedicated settlement/retry integration is ready, do not let
      // legacy FIFO or generic edits bypass the protected identity.
      const permitted=Object.keys(req.body).every(k=>k==="notes"||k==="status");
      const [attempt]=await tx.select({id:chequeCollectionAttemptsTable.id}).from(chequeCollectionAttemptsTable).where(eq(chequeCollectionAttemptsTable.chequeId,id)).limit(1);
      const safeStatus=status==null||status===existing.status||(!attempt&&existing.status==="pending"&&status==="bounced");
      if(!permitted||!safeStatus||existing.status==="cleared")return {kind:"installmentProtected" as const};
    }
    const isLinked = existing.receiptVoucherId != null || existing.paymentVoucherId != null;
    const touchesSettlementFields = amount != null || currency != null || exchangeRate != null || amountILSBody != null || type != null || tenantId !== undefined;
    if (isLinked && touchesSettlementFields) {
      return { kind: "linked" as const };
    }

    const newType = type != null ? type : existing.type;
    const newStatus = status != null ? status : existing.status;
    const newTenantId=tenantId===undefined?existing.tenantId:tenantId==null?null:Number(tenantId);
    if(newType==="incoming"&&newStatus==="cleared"&&existing.receiptVoucherId==null&&(existing.tenantId!=null||newTenantId!=null))return {kind:"needsReceipt" as const};
    const newAmountILS = amountILSBody != null ? Number(amountILSBody) : Number(existing.amountILS);
    const newBankAccountId = bankAccountId !== undefined
      ? (bankAccountId != null ? Number(bankAccountId) : null)
      : existing.bankAccountId;

    if (existing.receiptVoucherId != null && existing.tenantId != null) await lockTenantReceivables(tx, existing.tenantId);
    const oldContribution = chequeBankContribution(existing.type, existing.status, Number(existing.amountILS));
    const newContribution = chequeBankContribution(newType, newStatus, newAmountILS);
    // Friendly 400 instead of letting syncChequeLedger throw a raw 500 below.
    if (newContribution !== 0 && newBankAccountId == null) {
      return { kind: "noAccount" as const };
    }

    if (oldContribution !== 0 || newContribution !== 0 || newBankAccountId !== existing.bankAccountId) {
      // bankName is the drawer's bank, not ours — resolve strictly by id.
      if (oldContribution !== 0) await applyBankDelta(tx, { bankAccountId: existing.bankAccountId }, -oldContribution);
      if (newContribution !== 0) await applyBankDelta(tx, { bankAccountId: newBankAccountId }, newContribution);
    }

    const updates: Record<string, unknown> = {};
    // Core (correctable) fields — decimals stored as strings, matching insert.
    if (chequeNumber != null) updates.chequeNumber = chequeNumber;
    if (!isLinked) {
      if (type != null) updates.type = type;
      if (amount != null) updates.amount = String(amount);
      if (currency != null) updates.currency = currency;
      if (exchangeRate != null) updates.exchangeRate = String(exchangeRate);
      if (amountILSBody != null) updates.amountILS = String(amountILSBody);
      if (tenantId !== undefined) updates.tenantId = tenantId != null ? Number(tenantId) : null;
    }
    if (bankName != null) updates.bankName = bankName;
    if (chequeDate != null) updates.chequeDate = chequeDate;
    if (drawerName != null) updates.drawerName = drawerName;
    // Status / lifecycle / settlement fields.
    if (status != null) updates.status = status;
    if (notes !== undefined) updates.notes = notes;
    if (dueDate != null) updates.dueDate = dueDate;
    if (bankAccountId !== undefined) updates.bankAccountId = newBankAccountId;
    const [updated] = await tx.update(chequesTable).set(updates).where(eq(chequesTable.id, id)).returning();
    if (!updated) return { kind: "notFound" as const };

    // Ledger dual-write: recompute this cheque's effect from the new values —
    // clearing posts the movement, un-clearing/editing reverses+reposts.
    await syncChequeLedger(tx, {
      chequeId: updated.id, type: updated.type, status: updated.status,
      amountILS: updated.amountILS, bankAccountId: updated.bankAccountId,
      txnDate: updated.dueDate, tenantId: updated.tenantId, createdBy: user.userId,
    });

    // Receivable settlement: an incoming cheque linked to the receipt voucher
    // it originated from settles that voucher's tenant receivable the moment
    // it clears, and un-settles it (reverses the allocation + the tenant-
    // balance credit) the moment it stops being cleared (a bounce). tenantId/
    // receiptVoucherId can't change on a linked cheque (blocked above), so a
    // status-driven transition is the only way these two flags can differ.
    const wasSettling = chequeSettlesReceivable(existing);
    const nowSettling = chequeSettlesReceivable(updated);
    let settlementChange: "allocated" | "reversed" | null = null;
    if (wasSettling !== nowSettling) {
      const settlingTenantId = (wasSettling ? existing.tenantId : updated.tenantId)!;
      const settlingReceiptId = (wasSettling ? existing.receiptVoucherId : updated.receiptVoucherId)!;
      await lockTenantReceivables(tx, settlingTenantId);
      if (wasSettling) {
        await deallocateReceipt(tx, settlingReceiptId);
        await tx.update(tenantsTable).set({ balance: sql`${tenantsTable.balance} - ${Number(existing.amountILS)}` }).where(eq(tenantsTable.id, settlingTenantId));
        settlementChange = "reversed";
      } else {
        await allocateReceiptFIFO(tx, { receiptVoucherId: settlingReceiptId, tenantId: settlingTenantId, amountILS: Number(updated.amountILS) });
        await tx.update(tenantsTable).set({ balance: sql`${tenantsTable.balance} + ${Number(updated.amountILS)}` }).where(eq(tenantsTable.id, settlingTenantId));
        settlementChange = "allocated";
      }
    }

    const settlementDetail = settlementChange === "reversed"
      ? `ارتجاع شيك محصّل — تراجع تخصيص ${updated.amountILS} ₪ عن ذمة المستأجر #${updated.tenantId}`
      : settlementChange === "allocated"
        ? `تحصيل شيك — تخصيص ${updated.amountILS} ₪ لذمة المستأجر #${updated.tenantId}`
        : undefined;
    await logAction(user, "UPDATE", "cheque", updated.id, settlementDetail, tx);
    return { kind: "ok" as const, updated, settlementChange };
  });

  if (c.kind === "notFound") { res.status(404).json({ error: "Not found" }); return; }
  if (c.kind === "linked") { res.status(409).json({ error: "هذا الشيك مرتبط بسند؛ عدّل المبلغ أو العملة أو النوع أو المستأجر من السند نفسه" }); return; }
  if (c.kind === "installmentProtected") { res.status(409).json({error:"الشيك مرتبط بدفعة محمية؛ استخدم مسار التسوية أو إعادة التقديم المخصص"});return; }
  if (c.kind === "needsReceipt") { res.status(409).json({error:"اربط شيك المستأجر بسند قبض قبل التحصيل"});return; }
  if (c.kind === "noAccount") { res.status(400).json({ error: "اختر حساب التسوية (البنكي) قبل تحصيل الشيك أو صرفه" }); return; }
  // The settlement reversal/allocation is the financially significant part of
  // this edit (per the user's explicit requirement that a bounce-after-clear
  // be traced) — call it out in the audit trail, not just "status changed".
  res.json(shapeCheque(c.updated, null, null));
});

router.delete("/cheques/:id", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  // Reverse any bank contribution (i.e. if it had cleared) before deleting.
  const c = await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(chequesTable).where(eq(chequesTable.id, id)).for("update");
    if (!existing) return { kind: "notFound" as const };
    // A cheque linked to a voucher is deleted only via that voucher (which, while
    // the cheque is still pending, cascades the delete) — never directly here,
    // so a voucher never ends up pointing at a silently vanished cheque.
    const [protectedLink]=await tx.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,id));
    if (protectedLink || existing.receiptVoucherId != null || existing.paymentVoucherId != null) {
      return { kind: "linked" as const };
    }
    const contribution = chequeBankContribution(existing.type, existing.status, Number(existing.amountILS));
    if (contribution !== 0) await applyBankDelta(tx, { bankAccountId: existing.bankAccountId }, -contribution);
    // Ledger dual-write: reverse this cheque's movement before removing the row.
    await clearChequeLedger(tx, id);
    await tx.delete(chequesTable).where(eq(chequesTable.id, id));
    await logAction(user, "DELETE", "cheque", existing.id, undefined, tx);
    return { kind: "ok" as const, existing };
  });
  if (c.kind === "notFound") { res.status(404).json({ error: "Not found" }); return; }
  if (c.kind === "linked") { res.status(409).json({ error: "لا يمكن حذف شيك مرتبط بسند مباشرة؛ احذف أو عدّل السند الأصلي" }); return; }
  res.sendStatus(204);
});

export default router;
