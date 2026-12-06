import { Router } from "express";
import { db, paymentVouchersTable, chequesTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { generatePaymentVoucherNumber } from "../lib/vouchers";
import { applyBankDelta, missingChequeFields } from "../lib/bank";
import { syncVoucherLedger, clearVoucherLedger } from "../lib/voucherLedger";
import { syncChequeLedger } from "../lib/chequeLedger";
import { validateBody } from "../lib/validate";
import { CreatePaymentVoucherBody, UpdatePaymentVoucherBody } from "@workspace/api-zod";

import { validVoucherAmounts } from "../lib/voucherValidation";

const router = Router();

router.get("/payment-vouchers", authMiddleware, async (_req, res): Promise<void> => {
  const vouchers = await db.select().from(paymentVouchersTable).orderBy(sql`date desc, id desc`);
  const cheques = await db.select({ id: chequesTable.id, paymentVoucherId: chequesTable.paymentVoucherId, status: chequesTable.status }).from(chequesTable);
  const chequeByVoucher = Object.fromEntries(cheques.filter(c => c.paymentVoucherId != null).map(c => [c.paymentVoucherId as number, c]));
  res.json(vouchers.map(v => ({
    ...v, amount: Number(v.amount), exchangeRate: Number(v.exchangeRate), amountILS: Number(v.amountILS),
    chequeId: chequeByVoucher[v.id]?.id ?? null, chequeStatus: chequeByVoucher[v.id]?.status ?? null,
  })));
});

router.post("/payment-vouchers", authMiddleware, validateBody(CreatePaymentVoucherBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const { date, beneficiaryName, amount, currency, exchangeRate, amountILS, paymentMethod, category, bankAccountId, chequeNumber, bankName, chequeDate, dueDate, notes } = req.body;
  if (!date || !beneficiaryName || amount == null || !currency || !paymentMethod || !category) {
    res.status(400).json({ error: "Missing required fields" });
    return;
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
  // Atomically generate voucher number + insert in one transaction.
  // pg_advisory_xact_lock inside generatePaymentVoucherNumber serializes concurrent callers.
  const voucher = await db.transaction(async (tx) => {
    const voucherNumber = await generatePaymentVoucherNumber(tx);
    const [inserted] = await tx.insert(paymentVouchersTable).values({
      voucherNumber, date, beneficiaryName,
      amount: String(amount), currency, exchangeRate: String(exchangeRate ?? 1), amountILS: String(amountILS),
      paymentMethod, category,
      bankAccountId: bankAccountId != null ? Number(bankAccountId) : null,
      chequeNumber: chequeNumber ?? null, bankName: bankName ?? null,
      chequeDate: chequeDate ?? null, dueDate: dueDate ?? null,
      notes: notes ?? null,
    }).returning();
    // Bank balance: a bank_transfer payment debits the chosen account (by id).
    // A cheque payment's bank effect is deferred until the linked cheque
    // actually clears (see PATCH /cheques/:id) — issuing a cheque is not yet
    // money leaving our account.
    if (paymentMethod === "bank_transfer") {
      await applyBankDelta(tx, { bankAccountId: bankAccountId != null ? Number(bankAccountId) : null, bankName }, -Number(amountILS));
    }
    // Ledger dual-write (Phase 1): mirror this payment as a ledger movement.
    await syncVoucherLedger(tx, {
      kind: "payment", voucherId: inserted.id, paymentMethod,
      bankAccountId: bankAccountId != null ? Number(bankAccountId) : null,
      amountILS, txnDate: date, createdBy: user.userId,
    });
    // One cheque per voucher, auto-created instead of double-entered on the
    // Cheques page: it starts "pending" (no bank/ledger effect yet).
    if (isCheque) {
      const [cheque] = await tx.insert(chequesTable).values({
        chequeNumber: chequeNumber!, type: "outgoing", amount: String(amount), currency,
        exchangeRate: String(exchangeRate ?? 1), amountILS: String(amountILS),
        bankName: bankName!, chequeDate: chequeDate!, dueDate: dueDate!, status: "pending",
        drawerName: beneficiaryName,
        bankAccountId: bankAccountId != null ? Number(bankAccountId) : null,
        paymentVoucherId: inserted.id,
      }).returning();
      await syncChequeLedger(tx, {
        chequeId: cheque.id, type: cheque.type, status: cheque.status, amountILS: cheque.amountILS,
        bankAccountId: cheque.bankAccountId, txnDate: cheque.dueDate, tenantId: null, createdBy: user.userId,
      });
    }
    await logAction(user, "CREATE", "payment_voucher", inserted.id, undefined, tx);
    return inserted;
  });
  res.status(201).json({ ...voucher, amount: Number(voucher.amount), exchangeRate: Number(voucher.exchangeRate), amountILS: Number(voucher.amountILS) });
});

router.get("/payment-vouchers/:id", authMiddleware, async (req, res): Promise<void> => {
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const [v] = await db.select().from(paymentVouchersTable).where(eq(paymentVouchersTable.id, id));
  if (!v) { res.status(404).json({ error: "Not found" }); return; }
  const [cheque] = await db.select({ id: chequesTable.id, status: chequesTable.status }).from(chequesTable).where(eq(chequesTable.paymentVoucherId, id));
  res.json({ ...v, amount: Number(v.amount), exchangeRate: Number(v.exchangeRate), amountILS: Number(v.amountILS), chequeId: cheque?.id ?? null, chequeStatus: cheque?.status ?? null });
});

router.patch("/payment-vouchers/:id", authMiddleware, validateBody(UpdatePaymentVoucherBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);

  // Atomically: fetch existing → validate → reverse old bank balance → apply
  // new → update record. Every check that can reject the request runs BEFORE
  // the first write, so a rejection never leaves a partial mutation to roll back.
  const result = await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(paymentVouchersTable).where(eq(paymentVouchersTable.id, id)).for("update");
    if (!existing) return { kind: "notFound" as const };
    const [existingCheque] = await tx.select().from(chequesTable).where(eq(chequesTable.paymentVoucherId, id)).for("update");

    const oldBankName = existing.bankName;
    const oldAmountILS = Number(existing.amountILS);
    const oldMethod = existing.paymentMethod;
    const oldBankAccountId = existing.bankAccountId;
    const newBankName = req.body.bankName !== undefined ? req.body.bankName : oldBankName;
    const newAmountILS = req.body.amountILS != null ? Number(req.body.amountILS) : oldAmountILS;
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
    // a new document, matching the receipt-voucher side of this redesign.
    const touchesSettlement = req.body.amountILS != null || req.body.amount != null || req.body.currency != null
      || req.body.exchangeRate != null || req.body.paymentMethod != null;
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

    if (newAmountILS !== oldAmountILS || oldBankAccountId !== newBankAccountId || oldBankName !== newBankName || oldMethod !== newMethod) {
      // Reverse the old account's debit (add back), then apply the new debit —
      // keyed by bank_account_id (name only as a legacy fallback).
      if (oldMethod === "bank_transfer") {
        await applyBankDelta(tx, { bankAccountId: oldBankAccountId, bankName: oldBankName }, oldAmountILS);
      }
      if (newMethod === "bank_transfer") {
        await applyBankDelta(tx, { bankAccountId: newBankAccountId, bankName: newBankName }, -newAmountILS);
      }
    }

    const updates: Record<string, unknown> = {};
    if (req.body.bankAccountId !== undefined) updates.bankAccountId = newBankAccountId;
    const fields = ["date","beneficiaryName","amount","currency","exchangeRate","amountILS","paymentMethod","category","chequeNumber","bankName","chequeDate","dueDate","notes"];
    for (const f of fields) {
      if (req.body[f] !== undefined) {
        updates[f] = req.body[f] != null
          ? (["amount","exchangeRate","amountILS"].includes(f) ? String(req.body[f]) : req.body[f])
          : null;
      }
    }
    const [updated] = await tx.update(paymentVouchersTable).set(updates).where(eq(paymentVouchersTable.id, id)).returning();
    // Ledger dual-write: reverse the old movement and post the new effect.
    await syncVoucherLedger(tx, {
      kind: "payment", voucherId: id, paymentMethod: newMethod, bankAccountId: newBankAccountId,
      amountILS: newAmountILS, txnDate: (req.body.date ?? existing.date), createdBy: user.userId,
    });

    // Keep the linked cheque's lifecycle in step with the voucher.
    if (isOldCheque && isNewCheque && existingCheque) {
      const chequeUpdates: Record<string, unknown> = {};
      if (req.body.amount != null) chequeUpdates.amount = String(req.body.amount);
      if (req.body.currency != null) chequeUpdates.currency = req.body.currency;
      if (req.body.exchangeRate != null) chequeUpdates.exchangeRate = String(req.body.exchangeRate);
      if (newAmountILS !== oldAmountILS) chequeUpdates.amountILS = String(newAmountILS);
      if (req.body.bankAccountId !== undefined && newBankAccountId !== oldBankAccountId) {
        // A settled cheque's account is corrected through its existing cheque workflow.
        chequeUpdates.bankAccountId = newBankAccountId;
      }
      if (req.body.chequeNumber != null) chequeUpdates.chequeNumber = req.body.chequeNumber;
      if (req.body.bankName != null) chequeUpdates.bankName = req.body.bankName;
      if (req.body.chequeDate != null) chequeUpdates.chequeDate = req.body.chequeDate;
      if (req.body.dueDate != null) chequeUpdates.dueDate = req.body.dueDate;
      if (req.body.beneficiaryName !== undefined) chequeUpdates.drawerName = req.body.beneficiaryName;
      if (Object.keys(chequeUpdates).length > 0) {
        const [updatedCheque] = await tx.update(chequesTable).set(chequeUpdates).where(eq(chequesTable.id, existingCheque.id)).returning();
        // Keep the existing settlement-date convention; account corrections use the cheque workflow.
        await syncChequeLedger(tx, {
          chequeId: updatedCheque.id, type: updatedCheque.type, status: updatedCheque.status,
          amountILS: updatedCheque.amountILS, bankAccountId: updatedCheque.bankAccountId,
          txnDate: updatedCheque.dueDate, tenantId: null, createdBy: user.userId,
        });
      }
    } else if (isOldCheque && !isNewCheque && existingCheque) {
      // No longer a cheque voucher (still pending, per the lock above) — the
      // auto-created cheque has no reason to exist anymore.
      await tx.delete(chequesTable).where(eq(chequesTable.id, existingCheque.id));
    } else if (!isOldCheque && isNewCheque) {
      const [cheque] = await tx.insert(chequesTable).values({
        chequeNumber: newChequeNumber!, type: "outgoing", amount: String(req.body.amount ?? existing.amount), currency: req.body.currency ?? existing.currency,
        exchangeRate: String(req.body.exchangeRate ?? existing.exchangeRate), amountILS: String(newAmountILS),
        bankName: newBankName!, chequeDate: newChequeDate!, dueDate: newDueDate!, status: "pending",
        drawerName: req.body.beneficiaryName ?? existing.beneficiaryName,
        bankAccountId: newBankAccountId, paymentVoucherId: id,
      }).returning();
      await syncChequeLedger(tx, {
        chequeId: cheque.id, type: cheque.type, status: cheque.status, amountILS: cheque.amountILS,
        bankAccountId: cheque.bankAccountId, txnDate: cheque.dueDate, tenantId: null, createdBy: user.userId,
      });
    }

    if (!updated) throw new Error("Locked voucher disappeared");
    await logAction(user, "UPDATE", "payment_voucher", updated.id, undefined, tx);
    return { kind: "ok" as const, updated };
  });

  if (result.kind === "notFound") { res.status(404).json({ error: "Not found" }); return; }
  if (result.kind === "linked") { res.status(409).json({ error: "تعذّر التعديل: الشيك المرتبط بهذا السند تم تحصيله أو ارتجاعه فعلاً؛ صحّح ذلك بسند جديد" }); return; }
  if (result.kind === "invalidAmount") { res.status(400).json({ error: "تحقق من المبلغ وسعر الصرف والمبلغ المعادل بالشيكل" }); return; }
  if (result.kind === "missingChequeFields") { res.status(400).json({ error: "بيانات الشيك مطلوبة عند اختيار طريقة الدفع «شيك» (رقم الشيك، البنك، تاريخ الشيك، تاريخ الاستحقاق)" }); return; }
  // Defensive: a concurrent delete of this same voucher between our SELECT and
  // UPDATE (no explicit row lock is taken) could make the update affect 0 rows.
  if (result.updated == null) { res.status(404).json({ error: "Not found" }); return; }

  const v = result.updated;
  res.json({ ...v, amount: Number(v.amount), exchangeRate: Number(v.exchangeRate), amountILS: Number(v.amountILS) });
});

router.delete("/payment-vouchers/:id", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  // Fetch, reverse the bank debit (add back), and delete — all atomically.
  const result = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(paymentVouchersTable).where(eq(paymentVouchersTable.id, id)).for("update");
    if (!row) return { kind: "notFound" as const };
    const [existingCheque] = await tx.select().from(chequesTable).where(eq(chequesTable.paymentVoucherId, id)).for("update");
    // A cheque that has already cleared/bounced carries a real financial effect
    // — deleting the voucher out from under it would silently erase that
    // history. Void it via the cheque's own lifecycle instead.
    if (existingCheque && existingCheque.status !== "pending") {
      return { kind: "linked" as const };
    }
    if (row.paymentMethod === "bank_transfer") {
      await applyBankDelta(tx, { bankAccountId: row.bankAccountId, bankName: row.bankName }, Number(row.amountILS));
    }
    // Ledger dual-write: reverse this payment's movement before removing the row.
    await clearVoucherLedger(tx, "payment", id);
    // The linked cheque (still pending, per the guard above) goes with it.
    if (existingCheque) await tx.delete(chequesTable).where(eq(chequesTable.id, existingCheque.id));
    await tx.delete(paymentVouchersTable).where(eq(paymentVouchersTable.id, id));
    await logAction(user, "DELETE", "payment_voucher", row.id, undefined, tx);
    return { kind: "ok" as const, row };
  });
  if (result.kind === "notFound") { res.status(404).json({ error: "Not found" }); return; }
  if (result.kind === "linked") { res.status(409).json({ error: "تعذّر الحذف: الشيك المرتبط بهذا السند تم تحصيله أو ارتجاعه فعلاً؛ تعامل معه من صفحة الشيكات" }); return; }
  res.sendStatus(204);
});

export default router;
