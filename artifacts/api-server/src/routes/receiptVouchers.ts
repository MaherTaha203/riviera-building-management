import { Router } from "express";
import { db, receiptVouchersTable, tenantsTable, contractsTable, unitsTable, chequesTable, receiptAllocationsTable, rentChargesTable, installmentChequeLinksTable, receiptContractSettlementsTable } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { generateReceiptVoucherNumber } from "../lib/vouchers";
import { applyBankDelta, missingChequeFields } from "../lib/bank";
import { syncVoucherLedger, clearVoucherLedger } from "../lib/voucherLedger";
import { syncChequeLedger } from "../lib/chequeLedger";
import { allocateReceiptFIFO, deallocateReceipt, lockTenantReceivables } from "../lib/receivables";
import { validateBody } from "../lib/validate";
import { CreateReceiptVoucherBody, UpdateReceiptVoucherBody } from "@workspace/api-zod";

import { validVoucherAmounts } from "../lib/voucherValidation";

import {reverseScopedReceipt} from "../lib/scopedReceiptService";
import {scopedReceiptVoided,scopedReceiptOrigin} from "../lib/scopedReceiptVoided";
import {validDate} from "../lib/reportRead";
const router = Router();

const toNum = (v: unknown) => v != null ? Number(v) : null;

router.get("/receipt-vouchers", authMiddleware, async (_req, res): Promise<void> => {
  const vouchers = await db.select({voucher:receiptVouchersTable,voided:scopedReceiptVoided,scopedOrigin:scopedReceiptOrigin}).from(receiptVouchersTable).orderBy(sql`date desc, id desc`);
  const tenants = await db.select({ id: tenantsTable.id, name: tenantsTable.name }).from(tenantsTable);
  const contracts = await db.select({ id: contractsTable.id, contractNumber: contractsTable.contractNumber, unitId: contractsTable.unitId }).from(contractsTable);
  const units = await db.select({ id: unitsTable.id, unitNumber: unitsTable.unitNumber }).from(unitsTable);
  const cheques = await db.select({ id: chequesTable.id, receiptVoucherId: chequesTable.receiptVoucherId, status: chequesTable.status }).from(chequesTable);
  const links=await db.select({chequeId:installmentChequeLinksTable.chequeId}).from(installmentChequeLinksTable);
  const protectedIds=new Set(links.map(l=>l.chequeId));
  const settlements=await db.select().from(receiptContractSettlementsTable);
  const settlementOf=new Map(settlements.map(s=>[s.receiptVoucherId,s]));
  const tenantMap = Object.fromEntries(tenants.map(t => [t.id, t.name]));
  const contractMap = Object.fromEntries(contracts.map(c => [c.id, { number: c.contractNumber, unitId: c.unitId }]));
  const unitMap = Object.fromEntries(units.map(u => [u.id, u.unitNumber]));
  const chequeByVoucher = Object.fromEntries(cheques.filter(c => c.receiptVoucherId != null).map(c => [c.receiptVoucherId as number, c]));
  res.json(vouchers.map(({voucher:v,voided,scopedOrigin}) => ({
    voided,canReverseScoped:scopedOrigin&&!voided,
    ...v,
    amount: Number(v.amount),
    exchangeRate: Number(v.exchangeRate),
    amountILS: Number(v.amountILS),
    previousBalance: toNum(v.previousBalance),
    newBalance: toNum(v.newBalance),
    tenantName: v.tenantId ? tenantMap[v.tenantId] ?? null : null,
    contractNumber: v.contractId ? contractMap[v.contractId]?.number ?? null : null,
    unitNumber: v.contractId ? unitMap[contractMap[v.contractId]?.unitId ?? 0] ?? null : null,
    chequeId: chequeByVoucher[v.id]?.id ?? null,
    chequeStatus: chequeByVoucher[v.id]?.status ?? null,
    installmentProtected:protectedIds.has(chequeByVoucher[v.id]?.id??0)||settlementOf.has(v.id),contractSettlement:settlementOf.get(v.id)??null,
  })));
});

router.post("/receipt-vouchers", authMiddleware, validateBody(CreateReceiptVoucherBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const { date, payerName, tenantId, contractId, amount, currency, exchangeRate, amountILS, paymentMethod, bankAccountId, chequeNumber, bankName, chequeDate, dueDate, accountHolderName, notes } = req.body;
  if (!date || !payerName || amount == null || !currency || !paymentMethod) {
    res.status(400).json({ error: "Missing required fields" });
    return;
  }
  // Referential integrity: a linked tenant/contract must exist, otherwise the voucher
  // dangles and skews the tenant balance / account statement it should belong to.
  if (tenantId) {
    const [tenantRef] = await db.select({ id: tenantsTable.id }).from(tenantsTable).where(eq(tenantsTable.id, Number(tenantId)));
    if (!tenantRef) { res.status(400).json({ error: "Tenant not found" }); return; }
  }
  if (contractId) {
    const [contractRef] = await db.select({ id: contractsTable.id, tenantId: contractsTable.tenantId }).from(contractsTable).where(eq(contractsTable.id, Number(contractId)));
    if (!contractRef) { res.status(400).json({ error: "Contract not found" }); return; }
    if (tenantId != null && Number(tenantId) !== contractRef.tenantId) { res.status(400).json({ error: "العقد لا يعود للمستأجر المحدد" }); return; }
  }
  if (!validVoucherAmounts(amount, exchangeRate, amountILS)) {
    res.status(400).json({ error: "تحقق من المبلغ وسعر الصرف والمبلغ المعادل بالشيكل" });
    return;
  }
  const isCheque = paymentMethod === "cheque";
  if (isCheque && missingChequeFields({ chequeNumber, bankName, chequeDate, dueDate })) {
    res.status(400).json({ error: "بيانات الشيك مطلوبة عند اختيار طريقة الدفع «شيك» (رقم الشيك، البنك، تاريخ الشيك، تاريخ الاستحقاق)" });
    return;
  }
  // Atomically generate voucher number + insert + update tenant balance in one transaction.
  // pg_advisory_xact_lock inside generateReceiptVoucherNumber serializes concurrent callers.
  const voucher = await db.transaction(async (tx) => {
    const voucherNumber = await generateReceiptVoucherNumber(tx);
    if(isCheque&&tenantId){
      const [prior]=await tx.select({id:chequesTable.id}).from(chequesTable).where(and(eq(chequesTable.tenantId,Number(tenantId)),eq(chequesTable.type,"incoming"),sql`lower(trim(${chequesTable.chequeNumber}))=lower(trim(${chequeNumber!}))`,sql`lower(trim(${chequesTable.bankName}))=lower(trim(${bankName!}))`)).limit(1);
      if(prior)return null;
    }
    if (tenantId) await lockTenantReceivables(tx, Number(tenantId));
    let previousBalance: number | null = null;
    let newBalance: number | null = null;
    // A cheque receipt settles nothing yet — the tenant balance credit and the
    // rent-charge FIFO allocation are deferred until the linked cheque actually
    // clears (see PATCH /cheques/:id), so the system never shows a tenant as
    // paid while their cheque is still sitting in a drawer.
    if (tenantId && !isCheque) {
      const [tenant] = await tx.select().from(tenantsTable).where(eq(tenantsTable.id, Number(tenantId)));
      if (tenant) {
        previousBalance = Number(tenant.balance);
        newBalance = previousBalance + Number(amountILS);
        // Atomic increment (col = col + delta) — safe under concurrency, no lost updates.
        await tx.update(tenantsTable).set({ balance: sql`${tenantsTable.balance} + ${Number(amountILS)}` }).where(eq(tenantsTable.id, Number(tenantId)));
      }
    }
    const [inserted] = await tx.insert(receiptVouchersTable).values({
      voucherNumber, date, payerName,
      tenantId: tenantId ? Number(tenantId) : null,
      contractId: contractId ? Number(contractId) : null,
      amount: String(amount), currency,
      exchangeRate: String(exchangeRate ?? 1),
      amountILS: String(amountILS),
      paymentMethod,
      bankAccountId: bankAccountId != null ? Number(bankAccountId) : null,
      chequeNumber: chequeNumber ?? null, bankName: bankName ?? null,
      chequeDate: chequeDate ?? null, dueDate: dueDate ?? null,
      accountHolderName: accountHolderName ?? null,
      previousBalance: previousBalance != null ? String(previousBalance) : null,
      newBalance: newBalance != null ? String(newBalance) : null,
      notes: notes ?? null,
    }).returning();
    // Bank balance: a bank_transfer receipt credits the chosen account (by id).
    if (paymentMethod === "bank_transfer") {
      await applyBankDelta(tx, { bankAccountId: bankAccountId != null ? Number(bankAccountId) : null, bankName }, Number(amountILS));
    }
    // Ledger dual-write (Phase 1): mirror this receipt as a ledger movement.
    await syncVoucherLedger(tx, {
      kind: "receipt", voucherId: inserted.id, paymentMethod,
      bankAccountId: bankAccountId != null ? Number(bankAccountId) : null,
      amountILS, txnDate: date, tenantId: tenantId ? Number(tenantId) : null, createdBy: user.userId,
    });
    // Receivables (Phase 1): a tenant receipt is applied FIFO to open rent
    // charges. A general receipt (no tenant) allocates nothing. No-op until
    // charges exist; the remainder is an unallocated credit.
    if (tenantId && !isCheque) {
      await allocateReceiptFIFO(tx, { receiptVoucherId: inserted.id, tenantId: Number(tenantId), amountILS });
    }
    // One cheque per voucher, auto-created instead of double-entered on the
    // Cheques page: it starts "pending" (no bank/ledger/receivable effect —
    // syncChequeLedger below is a defensive no-op, matching direct creation).
    if (isCheque) {
      const [cheque] = await tx.insert(chequesTable).values({
        chequeNumber: chequeNumber!, type: "incoming", amount: String(amount), currency,
        exchangeRate: String(exchangeRate ?? 1), amountILS: String(amountILS),
        bankName: bankName!, chequeDate: chequeDate!, dueDate: dueDate!, status: "pending",
        drawerName: accountHolderName || payerName,
        tenantId: tenantId ? Number(tenantId) : null,
        bankAccountId: bankAccountId != null ? Number(bankAccountId) : null,
        receiptVoucherId: inserted.id,
      }).returning();
      await syncChequeLedger(tx, {
        chequeId: cheque.id, type: cheque.type, status: cheque.status, amountILS: cheque.amountILS,
        bankAccountId: cheque.bankAccountId, txnDate: cheque.dueDate, tenantId: cheque.tenantId, createdBy: user.userId,
      });
    }
    await logAction(user, "CREATE", "receipt_voucher", inserted.id, undefined, tx);
    return inserted;
  });
  if(!voucher){res.status(409).json({error:"الشيك مسجل مسبقاً؛ افتح الشيك الموجود لتجنب التكرار"});return;}
  res.status(201).json({ ...voucher, amount: Number(voucher.amount), exchangeRate: Number(voucher.exchangeRate), amountILS: Number(voucher.amountILS), previousBalance: toNum(voucher.previousBalance), newBalance: toNum(voucher.newBalance) });
});

router.get("/receipt-vouchers/:id", authMiddleware, async (req, res): Promise<void> => {
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const [record] = await db.select({voucher:receiptVouchersTable,voided:scopedReceiptVoided,scopedOrigin:scopedReceiptOrigin}).from(receiptVouchersTable).where(eq(receiptVouchersTable.id,id));
  const v=record?.voucher;
  if (!v) { res.status(404).json({ error: "Not found" }); return; }
  const [cheque] = await db.select({ id: chequesTable.id, status: chequesTable.status }).from(chequesTable).where(eq(chequesTable.receiptVoucherId, id));
  const [settlement]=await db.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,id));
  res.json({ ...v,voided:record!.voided,canReverseScoped:record!.scopedOrigin&&!record!.voided,contractSettlement:settlement??null,installmentProtected:!!settlement||!!(cheque&&(await db.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,cheque.id))).length), amount: Number(v.amount), exchangeRate: Number(v.exchangeRate), amountILS: Number(v.amountILS), previousBalance: toNum(v.previousBalance), newBalance: toNum(v.newBalance), chequeId: cheque?.id ?? null, chequeStatus: cheque?.status ?? null });
});

router.post("/receipt-vouchers/:id/reverse-scoped",authMiddleware,async(req,res):Promise<void>=>{
 const id=Number(req.params.id),b=req.body;
 const cents=(x:unknown)=>typeof x==="number"&&Number.isSafeInteger(x)&&x>0&&x<=99_999_999_999_999;
 if(!Number.isSafeInteger(id)||id<=0||id>2147483647||!b||!validDate(b.date)||b.date>new Date().toISOString().slice(0,10)||!cents(b.expectedBookedCents)||!cents(b.expectedSettlementCents)||typeof b.requestKey!=="string"||!b.requestKey.trim()||b.requestKey.length>120||typeof b.reason!=="string"||!b.reason.trim()||b.reason.length>1000){res.status(400).json({error:"بيانات عكس السند غير صالحة"});return;}
 const result=await reverseScopedReceipt(id,{date:b.date,requestKey:b.requestKey.trim(),reason:b.reason.trim(),expectedBookedCents:b.expectedBookedCents,expectedSettlementCents:b.expectedSettlementCents},(req as typeof req&{user:JwtPayload}).user);
 res.status(result.alreadyReversed?200:201).json(result);
});
router.patch("/receipt-vouchers/:id", authMiddleware, validateBody(UpdateReceiptVoucherBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);

  // Atomically: fetch existing → validate → compute tenant-balance delta → apply updates.
  // Every check that can reject the request runs BEFORE the first write, so a
  // rejection never leaves a partial mutation to roll back.
  const result = await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id, id)).for("update");
    if (!existing) return { kind: "notFound" as const };
    if((await tx.select({id:receiptContractSettlementsTable.receiptVoucherId}).from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,id)).limit(1)).length)return {kind:"installmentProtected" as const};
    const [existingCheque] = await tx.select().from(chequesTable).where(eq(chequesTable.receiptVoucherId, id)).for("update");
    if(existingCheque){
      const [protectedLink]=await tx.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,existingCheque.id));
      if(protectedLink)return {kind:"installmentProtected" as const};
    }

    const oldTenantId = existing.tenantId;
    const newTenantId = req.body.tenantId !== undefined
      ? (req.body.tenantId ? Number(req.body.tenantId) : null)
      : oldTenantId;
    const newContractId = req.body.contractId !== undefined ? (req.body.contractId ? Number(req.body.contractId) : null) : existing.contractId;
    if (req.body.tenantId !== undefined || req.body.contractId !== undefined) {
      if (newContractId != null) {
        const [contract] = await tx.select({ tenantId: contractsTable.tenantId }).from(contractsTable).where(eq(contractsTable.id, newContractId));
        if (!contract || (newTenantId != null && contract.tenantId !== newTenantId)) return { kind: "invalidLink" as const };
      }
    }
    // REC-01: a pure contract attribution is not a new collection, a
    // correction of money, or a request to recalculate FIFO. Preserve the
    // original receipt, its allocations and all ledger movements exactly.
    if (Object.keys(req.body).length === 1 && req.body.contractId !== undefined) {
      if (newContractId == null || oldTenantId == null ||
          (existing.contractId != null && existing.contractId !== newContractId) ||
          (existingCheque && (existingCheque.type !== "incoming" || existingCheque.tenantId !== oldTenantId))) {
        return { kind: "attributionConflict" as const };
      }
      await lockTenantReceivables(tx, oldTenantId);
      const allocations = await tx.select({
        contractId: rentChargesTable.contractId,
        tenantId: rentChargesTable.tenantId,
        status: rentChargesTable.status,
      }).from(receiptAllocationsTable)
        .innerJoin(rentChargesTable, eq(receiptAllocationsTable.rentChargeId, rentChargesTable.id))
        .where(eq(receiptAllocationsTable.receiptVoucherId, id));
      if (allocations.some(a => a.contractId !== newContractId || a.tenantId !== oldTenantId || a.status === "cancelled")) {
        return { kind: "attributionConflict" as const };
      }
      if (existing.contractId === newContractId) return { kind: "ok" as const, updated: existing };
      const [updated] = await tx.update(receiptVouchersTable).set({contractId:newContractId})
        .where(eq(receiptVouchersTable.id,id)).returning();
      if (!updated) throw new Error("Locked receipt disappeared");
      await logAction(user,"UPDATE","receipt_voucher",id,
        JSON.stringify({operation:"contract_attribution",before:existing.contractId,after:newContractId}),tx);
      return { kind: "ok" as const, updated };
    }
    const oldAmountILS = Number(existing.amountILS);
    const newAmountILS = req.body.amountILS != null ? Number(req.body.amountILS) : oldAmountILS;

    const oldBankName = existing.bankName;
    const oldMethod = existing.paymentMethod;
    const oldBankAccountId = existing.bankAccountId;
    const newBankName = req.body.bankName !== undefined ? req.body.bankName : oldBankName;
    const newMethod = req.body.paymentMethod ?? oldMethod;
    const newBankAccountId = req.body.bankAccountId !== undefined
      ? (req.body.bankAccountId != null ? Number(req.body.bankAccountId) : null)
      : oldBankAccountId;
    if ((req.body.amount !== undefined || req.body.exchangeRate !== undefined || req.body.amountILS !== undefined) &&
        !validVoucherAmounts(req.body.amount ?? existing.amount, req.body.exchangeRate ?? existing.exchangeRate, newAmountILS)) {
      return { kind: "invalidAmount" as const };
    }
    const isOldCheque = oldMethod === "cheque";
    const isNewCheque = newMethod === "cheque";

    // Once the linked cheque has actually cleared or bounced, the voucher's
    // settlement-relevant fields are locked — correcting them must go through
    // a new document, exactly like any other settled financial record in this
    // system (freeze: never mutate a posted effect in place).
    const touchesSettlement = req.body.amountILS != null || req.body.amount != null || req.body.currency != null
      || req.body.exchangeRate != null || req.body.tenantId !== undefined || req.body.paymentMethod != null;
    if (existingCheque && existingCheque.status !== "pending" && (touchesSettlement ||
        (req.body.bankAccountId !== undefined && newBankAccountId !== oldBankAccountId))) {
      return { kind: "linked" as const };
    }
    const newChequeNumber = req.body.chequeNumber !== undefined ? req.body.chequeNumber : existing.chequeNumber;
    const newChequeDate = req.body.chequeDate !== undefined ? req.body.chequeDate : existing.chequeDate;
    const newDueDate = req.body.dueDate !== undefined ? req.body.dueDate : existing.dueDate;
    if (isNewCheque && missingChequeFields({ chequeNumber: newChequeNumber, bankName: newBankName, chequeDate: newChequeDate, dueDate: newDueDate })) {
      return { kind: "missingChequeFields" as const };
    }

    // A cheque receipt's money/receivable effect is deferred (see POST above),
    // so only a NON-cheque method has a live tenant-balance credit + FIFO
    // allocation to reverse/reapply here (a linked cheque that already cleared
    // is covered by the lock above — by the time we reach this line it's still
    // pending, i.e. it never ran this effect either).
    const oldHasEffect = !isOldCheque;
    const newHasEffect = !isNewCheque;
    // Stable ordering prevents opposite tenant transfers from locking in reverse order.
    const tenantIds = [...new Set([oldTenantId, newTenantId].filter((v): v is number => v != null))].sort((a, b) => a - b);
    for (const tenantId of tenantIds) await lockTenantReceivables(tx, tenantId);

    if (oldHasEffect && oldTenantId) {
      await tx.update(tenantsTable).set({ balance: sql`${tenantsTable.balance} - ${oldAmountILS}` }).where(eq(tenantsTable.id, oldTenantId));
    }
    if (newHasEffect && newTenantId) {
      await tx.update(tenantsTable).set({ balance: sql`${tenantsTable.balance} + ${newAmountILS}` }).where(eq(tenantsTable.id, newTenantId));
    }

    if (newAmountILS !== oldAmountILS || oldBankAccountId !== newBankAccountId || oldBankName !== newBankName || oldMethod !== newMethod) {
      // Reverse the old account's credit, then apply the new one — keyed by
      // bank_account_id (name only as a legacy fallback inside applyBankDelta).
      if (oldMethod === "bank_transfer") {
        await applyBankDelta(tx, { bankAccountId: oldBankAccountId, bankName: oldBankName }, -oldAmountILS);
      }
      if (newMethod === "bank_transfer") {
        await applyBankDelta(tx, { bankAccountId: newBankAccountId, bankName: newBankName }, newAmountILS);
      }
    }

    // Build the column update set
    const updates: Record<string, unknown> = {};
    if (req.body.tenantId !== undefined) updates.tenantId = newTenantId;
    if (req.body.contractId !== undefined) updates.contractId = req.body.contractId ? Number(req.body.contractId) : null;
    if (req.body.bankAccountId !== undefined) updates.bankAccountId = newBankAccountId;
    const scalarFields = ["date","payerName","amount","currency","exchangeRate","amountILS","paymentMethod","chequeNumber","bankName","chequeDate","dueDate","accountHolderName","notes"];
    for (const f of scalarFields) {
      if (req.body[f] !== undefined) {
        updates[f] = req.body[f] != null
          ? (["amount","exchangeRate","amountILS"].includes(f) ? String(req.body[f]) : req.body[f])
          : null;
      }
    }

    const [updated] = await tx.update(receiptVouchersTable).set(updates).where(eq(receiptVouchersTable.id, id)).returning();
    // Ledger dual-write: reverse the old movement and post the new effect.
    await syncVoucherLedger(tx, {
      kind: "receipt", voucherId: id, paymentMethod: newMethod, bankAccountId: newBankAccountId,
      amountILS: newAmountILS, txnDate: (req.body.date ?? existing.date), tenantId: newTenantId, createdBy: user.userId,
    });
    // Receivables: reverse the old FIFO allocation (if it was ever live) and
    // re-apply with new values (if it is live now).
    if (oldHasEffect) await deallocateReceipt(tx, id);
    if (newHasEffect && newTenantId) {
      await allocateReceiptFIFO(tx, { receiptVoucherId: id, tenantId: newTenantId, amountILS: newAmountILS });
    }

    // Keep the linked cheque's lifecycle in step with the voucher.
    if (isOldCheque && isNewCheque && existingCheque) {
      const chequeUpdates: Record<string, unknown> = {};
      if (req.body.amount != null) chequeUpdates.amount = String(req.body.amount);
      if (req.body.currency != null) chequeUpdates.currency = req.body.currency;
      if (req.body.exchangeRate != null) chequeUpdates.exchangeRate = String(req.body.exchangeRate);
      if (newAmountILS !== oldAmountILS) chequeUpdates.amountILS = String(newAmountILS);
      if (newTenantId !== existingCheque.tenantId) chequeUpdates.tenantId = newTenantId;
      if (req.body.bankAccountId !== undefined && newBankAccountId !== oldBankAccountId) {
        // A settled cheque's account is corrected through its existing cheque workflow.
        chequeUpdates.bankAccountId = newBankAccountId;
      }
      if (req.body.chequeNumber != null) chequeUpdates.chequeNumber = req.body.chequeNumber;
      if (req.body.bankName != null) chequeUpdates.bankName = req.body.bankName;
      if (req.body.chequeDate != null) chequeUpdates.chequeDate = req.body.chequeDate;
      if (req.body.dueDate != null) chequeUpdates.dueDate = req.body.dueDate;
      if (req.body.accountHolderName !== undefined || req.body.payerName !== undefined) {
        chequeUpdates.drawerName = (req.body.accountHolderName ?? existing.accountHolderName) || (req.body.payerName ?? existing.payerName);
      }
      if (Object.keys(chequeUpdates).length > 0) {
        const [updatedCheque] = await tx.update(chequesTable).set(chequeUpdates).where(eq(chequesTable.id, existingCheque.id)).returning();
        // Keep the existing settlement-date convention; account corrections use the cheque workflow.
        await syncChequeLedger(tx, {
          chequeId: updatedCheque.id, type: updatedCheque.type, status: updatedCheque.status,
          amountILS: updatedCheque.amountILS, bankAccountId: updatedCheque.bankAccountId,
          txnDate: updatedCheque.dueDate, tenantId: updatedCheque.tenantId, createdBy: user.userId,
        });
      }
    } else if (isOldCheque && !isNewCheque && existingCheque) {
      // No longer a cheque voucher (still pending, per the lock above) — the
      // auto-created cheque has no reason to exist anymore.
      await tx.delete(chequesTable).where(eq(chequesTable.id, existingCheque.id));
    } else if (!isOldCheque && isNewCheque) {
      const [cheque] = await tx.insert(chequesTable).values({
        chequeNumber: newChequeNumber!, type: "incoming", amount: String(req.body.amount ?? existing.amount), currency: req.body.currency ?? existing.currency,
        exchangeRate: String(req.body.exchangeRate ?? existing.exchangeRate), amountILS: String(newAmountILS),
        bankName: newBankName!, chequeDate: newChequeDate!, dueDate: newDueDate!, status: "pending",
        drawerName: (req.body.accountHolderName ?? existing.accountHolderName) || (req.body.payerName ?? existing.payerName),
        tenantId: newTenantId, bankAccountId: newBankAccountId, receiptVoucherId: id,
      }).returning();
      await syncChequeLedger(tx, {
        chequeId: cheque.id, type: cheque.type, status: cheque.status, amountILS: cheque.amountILS,
        bankAccountId: cheque.bankAccountId, txnDate: cheque.dueDate, tenantId: cheque.tenantId, createdBy: user.userId,
      });
    }

    if (!updated) throw new Error("Locked voucher disappeared");
    await logAction(user, "UPDATE", "receipt_voucher", updated.id, undefined, tx);
    return { kind: "ok" as const, updated };
  });

  if (result.kind === "notFound") { res.status(404).json({ error: "Not found" }); return; }
  if (result.kind === "installmentProtected") { res.status(409).json({error:"السند مرتبط بدفعة محمية؛ استخدم مسار التصحيح المحاسبي"});return; }
  if (result.kind === "linked") { res.status(409).json({ error: "تعذّر التعديل: الشيك المرتبط بهذا السند تم تحصيله أو ارتجاعه فعلاً؛ صحّح ذلك بسند جديد" }); return; }
  if (result.kind === "attributionConflict") { res.status(409).json({error:"لا يمكن ربط السند: يوجد تعارض مع عقد أو مستأجر أو تخصيص سابق؛ راجع الحساب أولاً"}); return; }
  if (result.kind === "invalidLink") { res.status(400).json({ error: "العقد لا يعود للمستأجر المحدد أو غير موجود" }); return; }
  if (result.kind === "invalidAmount") { res.status(400).json({ error: "تحقق من المبلغ وسعر الصرف والمبلغ المعادل بالشيكل" }); return; }
  if (result.kind === "missingChequeFields") { res.status(400).json({ error: "بيانات الشيك مطلوبة عند اختيار طريقة الدفع «شيك» (رقم الشيك، البنك، تاريخ الشيك، تاريخ الاستحقاق)" }); return; }
  // Defensive: a concurrent delete of this same voucher between our SELECT and
  // UPDATE (no explicit row lock is taken) could make the update affect 0 rows.
  if (result.updated == null) { res.status(404).json({ error: "Not found" }); return; }

  const v = result.updated;
  res.json({ ...v, amount: Number(v.amount), exchangeRate: Number(v.exchangeRate), amountILS: Number(v.amountILS), previousBalance: toNum(v.previousBalance), newBalance: toNum(v.newBalance) });
});

router.delete("/receipt-vouchers/:id", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  // Fetch, reverse the tenant + bank balances, and delete — all atomically.
  const result = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.id, id)).for("update");
    if (!row) return { kind: "notFound" as const };
    if((await tx.select({id:receiptContractSettlementsTable.receiptVoucherId}).from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,id)).limit(1)).length)return {kind:"installmentProtected" as const};
    const [existingCheque] = await tx.select().from(chequesTable).where(eq(chequesTable.receiptVoucherId, id)).for("update");
    if(existingCheque){
      const [protectedLink]=await tx.select().from(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,existingCheque.id));
      if(protectedLink)return {kind:"installmentProtected" as const};
    }
    // A cheque that has already cleared/bounced carries a real financial effect
    // (bank balance, ledger, and possibly a settled receivable) — deleting the
    // voucher out from under it would silently erase that history. Void it via
    // the cheque's own lifecycle instead.
    if (existingCheque && existingCheque.status !== "pending") {
      return { kind: "linked" as const };
    }
    const isCheque = row.paymentMethod === "cheque";
    if (row.tenantId) await lockTenantReceivables(tx, row.tenantId);
    if (!isCheque && row.tenantId) {
      await tx.update(tenantsTable).set({ balance: sql`${tenantsTable.balance} - ${Number(row.amountILS)}` }).where(eq(tenantsTable.id, row.tenantId));
    }
    if (row.paymentMethod === "bank_transfer") {
      await applyBankDelta(tx, { bankAccountId: row.bankAccountId, bankName: row.bankName }, -Number(row.amountILS));
    }
    // Receivables: remove this receipt's FIFO allocations (frees the charges)
    // before the row goes — receipt_allocations → receipt_vouchers is RESTRICT.
    if (!isCheque) await deallocateReceipt(tx, id);
    // Ledger dual-write: reverse this receipt's movement before removing the row.
    await clearVoucherLedger(tx, "receipt", id);
    // The linked cheque (still pending, per the guard above) goes with it.
    if (existingCheque) await tx.delete(chequesTable).where(eq(chequesTable.id, existingCheque.id));
    await tx.delete(receiptVouchersTable).where(eq(receiptVouchersTable.id, id));
    await logAction(user, "DELETE", "receipt_voucher", row.id, undefined, tx);
    return { kind: "ok" as const, row };
  });
  if (result.kind === "notFound") { res.status(404).json({ error: "Not found" }); return; }
  if (result.kind === "installmentProtected") { res.status(409).json({error:"السند مرتبط بدفعة محمية؛ استخدم مسار التصحيح المحاسبي"});return; }
  if (result.kind === "linked") { res.status(409).json({ error: "تعذّر الحذف: الشيك المرتبط بهذا السند تم تحصيله أو ارتجاعه فعلاً؛ تعامل معه من صفحة الشيكات" }); return; }
  res.sendStatus(204);
});

export default router;
