import {scopedReceiptVoided} from "../lib/scopedReceiptVoided";
import { Router } from "express";
import { db, receiptVouchersTable, paymentVouchersTable, accountsTable, transfersTable, financialMovementsTable } from "@workspace/db";
import { eq, sql, and } from "drizzle-orm";
import { authMiddleware } from "../lib/auth";
import { cashBalanceILS, resolveCashAccountId } from "../lib/accounts";
import { effectiveVoucherMovements } from "../lib/effectiveVoucherMovements";

const router = Router();

router.get("/cash-fund", authMiddleware, async (_req, res): Promise<void> => {
  // Read-cutover (Phase 1): the cash balance is now the ledger projection of the
  // main cash account — the authoritative source (freeze: balances are
  // projections). The legacy voucher-sum is kept as a self-guarding fallback:
  // until the cash account has any posted movement, we still trust the legacy
  // figure so a balance is never wrongly shown as zero.
  const [cashIn] = await db.select({ total: sql<number>`coalesce(sum(amount_ils), 0)` }).from(receiptVouchersTable).where(and(eq(receiptVouchersTable.paymentMethod, "cash"),sql`not (${scopedReceiptVoided})`));
  const [cashOut] = await db.select({ total: sql<number>`coalesce(sum(amount_ils), 0)` }).from(paymentVouchersTable).where(eq(paymentVouchersTable.paymentMethod, "cash"));
  const legacy = Number(cashIn.total) - Number(cashOut.total);

  const balance = await cashBalanceILS(db, legacy);
  res.json({ balanceILS: balance, lastUpdated: new Date().toISOString() });
});

router.get("/cash-fund/transactions", authMiddleware, async (_req, res): Promise<void> => {
  const receipts = await db.select().from(receiptVouchersTable).where(eq(receiptVouchersTable.paymentMethod, "cash")).orderBy(sql`date asc, id asc`);
  const payments = await db.select().from(paymentVouchersTable).where(eq(paymentVouchersTable.paymentMethod, "cash")).orderBy(sql`date asc, id asc`);

  const cashId = await resolveCashAccountId(db);
  const [cash] = cashId == null ? [] : await db.select().from(accountsTable).where(eq(accountsTable.id, cashId));
  const movements = cashId == null ? [] : await db.select().from(financialMovementsTable)
    .where(and(eq(financialMovementsTable.accountId, cashId), eq(financialMovementsTable.status, "posted")))
    .orderBy(financialMovementsTable.txnDate, financialMovementsTable.id);
  // Use exactly the same posted movements as the balance projection, including
  // adjustments and reversals. Never invent a balancing difference.
  if (cash && movements.length > 0) {
    const receiptMap = new Map(receipts.map(r => [r.id, r]));
    const paymentMap = new Map(payments.map(p => [p.id, p]));
    const transfers = await db.select().from(transfersTable);
    const transferMap = new Map(transfers.map(t => [t.id, t]));
    const accounts = await db.select({ id: accountsTable.id, name: accountsTable.name }).from(accountsTable);
    const names = new Map(accounts.map(a => [a.id, a.name]));
    let balance = Number(cash.openingBalanceILS);
    const labels: Record<string, string> = { receipt: "قبض", payment: "صرف", transfer: "تحويل", cheque: "شيك", adjustment: "تسوية", opening: "قيد افتتاحي", closing: "قيد إقفال" };
    const rows = effectiveVoucherMovements(movements).map((m, i) => {
      const credit = m.direction === "credit" ? Number(m.amountILS) : 0;
      const debit = m.direction === "debit" ? Number(m.amountILS) : 0;
      balance = Math.round((balance + credit - debit) * 100) / 100;
      const r = m.sourceId == null ? undefined : receiptMap.get(m.sourceId);
      const p = m.sourceId == null ? undefined : paymentMap.get(m.sourceId);
      const t = m.sourceId == null ? undefined : transferMap.get(m.sourceId);
      let description = (labels[m.sourceType] ?? m.sourceType) + (m.sourceId == null ? "" : " #" + m.sourceId);
      if (m.sourceType === "receipt" && r) description = "قبض - " + r.payerName + " - " + r.voucherNumber;
      if (m.sourceType === "payment" && p) description = "صرف - " + p.beneficiaryName + " - " + p.voucherNumber;
      if (m.sourceType === "transfer" && t) {
        const incoming = m.direction === "credit";
        const other = t.toAccountId === cashId ? t.fromAccountId : t.toAccountId;
        description = (incoming ? "تحويل من " : "تحويل إلى ") + (names.get(other) ?? "#" + other);
      }
      if (m.reversesId != null) description = "عكس — " + description;
      const referenceType = m.sourceType === "receipt" ? "receipt_voucher" : m.sourceType === "payment" ? "payment_voucher" : m.sourceType;
      return { id: i + 1, date: m.txnDate, description, debit, credit, balance, type: m.sourceType, referenceId: m.sourceId, referenceType };
    });
    res.json(rows);
    return;
  }

  // Same legacy fallback as the cash balance endpoint.
  const txs = [
    ...receipts.map(r => ({ id: r.id, date: r.date, description: `قبض - ${r.payerName} - ${r.voucherNumber}`, debit: 0, credit: Number(r.amountILS), type: "receipt", referenceId: r.id, referenceType: "receipt_voucher" })),
    ...payments.map(p => ({ id: p.id + 1000000, date: p.date, description: `صرف - ${p.beneficiaryName} - ${p.voucherNumber}`, debit: Number(p.amountILS), credit: 0, type: "payment", referenceId: p.id, referenceType: "payment_voucher" })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  let balance = 0;
  res.json(txs.map((tx, i) => {
    balance = Math.round((balance + tx.credit - tx.debit) * 100) / 100;
    return { ...tx, id: i + 1, balance };
  }));
});

export default router;
