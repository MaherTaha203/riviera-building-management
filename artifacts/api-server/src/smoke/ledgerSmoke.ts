import { ClosedPeriodError } from "../lib/ledger";
// ---------------------------------------------------------------------------
// Ledger dual-write smoke (Phase 1, slice 7). Turns the manual verification of
// slices 5 & 6 into an automated, deterministic regression guard: it drives
// receipts, payments and cheques through the real ledger bridges against a live
// Postgres and asserts every projected balance, so a future change that breaks
// direction mapping, account resolution, or reversal is caught in CI.
//
// It uses synthetic source ids (financial_movements.source_id has no FK), so it
// exercises the ledger without needing the legacy voucher/cheque rows. Run it
// against a freshly migrated database; it provisions its own prerequisites
// (a user, a cash account, a bank account) idempotently.
//
//   DATABASE_URL=… tsx src/smoke/ledgerSmoke.ts
// ---------------------------------------------------------------------------
import { db, pool, accountsTable, bankAccountsTable, financialPeriodsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { accountBalanceILS, setTransferLedgerEffect, postJournalEntry, reverseJournalEntry } from "../lib/ledger";
import { syncVoucherLedger, clearVoucherLedger } from "../lib/voucherLedger";
import { syncChequeLedger, clearChequeLedger } from "../lib/chequeLedger";
import { syncChargeLedger, clearChargeLedger } from "../lib/chargeLedger";
import { mirrorBankAccount, resolveCashAccountId, resolveSystemAccountId, SYSTEM_ACCOUNTS } from "../lib/accounts";

const USER = 1;
let failures = 0;

function assertEq(label: string, actual: number, expected: number) {
  const ok = Math.abs(actual - expected) < 0.005;
  console.log(`  ${ok ? "✓" : "✗"} ${label}: ${actual.toFixed(2)} (expect ${expected.toFixed(2)})`);
  if (!ok) failures++;
}

async function ensurePrereqs(): Promise<{ cashAccId: number; bankLegacyId: number; receivableAccId: number; expenseAccId: number; incomeAccId: number }> {
  // A user row for created_by (FK → users.id). Idempotent.
  await db.execute(sql`
    insert into users (id, username, password_hash, name, role)
    values (${USER}, 'smoke', 'x', 'Smoke', 'admin')
    on conflict (id) do nothing
  `);
  // A cash account (the same one provision:accounts would create).
  let cashAccId = await resolveCashAccountId(db);
  if (cashAccId == null) {
    const [cash] = await db.insert(accountsTable).values({
      kind: "cash", type: "asset", name: "الصندوق الرئيسي", currency: "ILS",
      openingBalanceILS: "0", openingDate: "2026-01-01", openingSource: "smoke",
    }).returning();
    cashAccId = cash.id;
  }
  // The system contra accounts double-entry postings hit. Idempotent: CI runs
  // migrate (not provision) before this smoke, so it seeds what it needs.
  const seed: Array<[string, string, string]> = [
    ["asset", SYSTEM_ACCOUNTS.RECEIVABLE, "ذمم مدينة — مستأجرون"],
    ["expense", SYSTEM_ACCOUNTS.EXPENSES, "المصروفات"],
    ["income", SYSTEM_ACCOUNTS.RENT_INCOME, "إيراد الإيجار"],
  ];
  for (const [type, code, name] of seed) {
    await db.execute(sql`
      insert into accounts (type, code, name, is_system, currency, opening_balance_ils, opening_source)
      values (${type}, ${code}, ${name}, true, 'ILS', '0', 'smoke')
      on conflict (code) do nothing
    `);
  }
  const receivableAccId = (await resolveSystemAccountId(db, SYSTEM_ACCOUNTS.RECEIVABLE))!;
  const expenseAccId = (await resolveSystemAccountId(db, SYSTEM_ACCOUNTS.EXPENSES))!;
  const incomeAccId = (await resolveSystemAccountId(db, SYSTEM_ACCOUNTS.RENT_INCOME))!;
  // A legacy bank account + its unified mirror.
  const [bank] = await db.insert(bankAccountsTable).values({
    bankName: "بنك الاختبار", accountNumber: "SMOKE-1", accountName: "جاري", currency: "ILS",
  }).returning();
  await mirrorBankAccount(db, bank);
  return { cashAccId, bankLegacyId: bank.id, receivableAccId, expenseAccId, incomeAccId };
}

async function main() {
  const { cashAccId, bankLegacyId, receivableAccId, expenseAccId, incomeAccId } = await ensurePrereqs();
  const bal = (id: number) => accountBalanceILS(db, id);

  console.log("ledger dual-write smoke\n");

  // --- receipts / payments (slice 5) --------------------------------------
  await db.transaction((tx) => syncVoucherLedger(tx, {
    kind: "receipt", voucherId: 9001, paymentMethod: "cash",
    amountILS: 1000, txnDate: "2026-09-01", createdBy: USER,
  }));
  assertEq("cash after cash receipt 1000", await bal(cashAccId), 1000);

  await db.transaction((tx) => syncVoucherLedger(tx, {
    kind: "receipt", voucherId: 9001, paymentMethod: "cash",
    amountILS: 1500, txnDate: "2026-09-01", createdBy: USER,
  }));
  assertEq("cash after editing that receipt to 1500", await bal(cashAccId), 1500);

  await db.transaction((tx) => syncVoucherLedger(tx, {
    kind: "receipt", voucherId: 9002, paymentMethod: "bank_transfer", bankAccountId: bankLegacyId,
    amountILS: 500, txnDate: "2026-09-02", createdBy: USER,
  }));
  const bankAccId = (await resolveMirror(bankLegacyId));
  assertEq("bank after bank receipt 500", await bal(bankAccId), 500);

  await db.transaction((tx) => syncVoucherLedger(tx, {
    kind: "payment", voucherId: 9003, paymentMethod: "bank_transfer", bankAccountId: bankLegacyId,
    amountILS: 200, txnDate: "2026-09-03", createdBy: USER,
  }));
  assertEq("bank after bank payment 200", await bal(bankAccId), 300);

  await db.transaction((tx) => clearVoucherLedger(tx, "payment", 9003));
  assertEq("bank after deleting the payment", await bal(bankAccId), 500);

  // --- cheques (slice 6) --------------------------------------------------
  await db.transaction((tx) => syncChequeLedger(tx, {
    chequeId: 9101, type: "incoming", status: "cleared", amountILS: 800,
    bankAccountId: bankLegacyId, txnDate: "2026-09-10", createdBy: USER,
  }));
  assertEq("bank after clearing incoming cheque 800", await bal(bankAccId), 1300);

  await db.transaction((tx) => syncChequeLedger(tx, {
    chequeId: 9102, type: "outgoing", status: "cleared", amountILS: 300,
    bankAccountId: bankLegacyId, txnDate: "2026-09-12", createdBy: USER,
  }));
  assertEq("bank after clearing outgoing cheque 300", await bal(bankAccId), 1000);

  await db.transaction((tx) => syncChequeLedger(tx, {
    chequeId: 9102, type: "outgoing", status: "bounced", amountILS: 300,
    bankAccountId: bankLegacyId, txnDate: "2026-09-12", createdBy: USER,
  }));
  assertEq("bank after bouncing that outgoing cheque", await bal(bankAccId), 1300);

  await db.transaction((tx) => clearChequeLedger(tx, 9101));
  assertEq("bank after deleting the incoming cheque", await bal(bankAccId), 500);

  // --- final projections --------------------------------------------------
  console.log("\nfinal projections:");
  assertEq("cash total", await bal(cashAccId), 1500);
  assertEq("bank total", await bal(bankAccId), 500);

  // A cleared bank_transfer that cannot resolve an account must throw (freeze
  // P3: no silent skip), not silently post nothing.
  let threw = false;
  try {
    await db.transaction((tx) => syncVoucherLedger(tx, {
      kind: "receipt", voucherId: 9999, paymentMethod: "bank_transfer", bankAccountId: 999999,
      amountILS: 10, txnDate: "2026-09-01", createdBy: USER,
    }));
  } catch { threw = true; }
  console.log(`  ${threw ? "✓" : "✗"} unresolvable bank_transfer rejects the transaction`);
  if (!threw) failures++;

  // --- transfers (slice 15): balanced pair, nets to zero across the ledger ---
  console.log("\ntransfers:");
  await db.transaction((tx) => setTransferLedgerEffect(tx, 9201, {
    fromAccountId: cashAccId, toAccountId: bankAccId, amountILS: 400, txnDate: "2026-09-15", createdBy: USER,
  }));
  assertEq("cash after transfer 400 → bank", await bal(cashAccId), 1100);
  assertEq("bank after transfer 400 ← cash", await bal(bankAccId), 900);
  await db.transaction((tx) => setTransferLedgerEffect(tx, 9201, null));
  assertEq("cash after reversing the transfer", await bal(cashAccId), 1500);
  assertEq("bank after reversing the transfer", await bal(bankAccId), 500);

  // --- closed periods (slice 17): posting into a closed period is rejected ---
  console.log("\nclosed periods:");
  const [frozen] = await db.insert(financialPeriodsTable).values({ label: "2026-08", startDate: "2026-08-01", endDate: "2026-08-31", status: "closed" }).returning();
  let blocked = false;
  try {
    await db.transaction((tx) => syncVoucherLedger(tx, {
      kind: "receipt", voucherId: 9301, paymentMethod: "cash", amountILS: 100, txnDate: "2026-08-15", createdBy: USER,
    }));
  } catch { blocked = true; }
  console.log(`  ${blocked ? "✓" : "✗"} a receipt dated inside the closed period (2026-08) is rejected`);
  if (!blocked) failures++;
  // A prior uncovered date is protected by the later cumulative close.
  let gapRefused = false;
  try {
    await db.transaction(tx => syncVoucherLedger(tx, {
      kind: "receipt", voucherId: 9302, paymentMethod: "cash", amountILS: 100, txnDate: "2026-07-15", createdBy: USER,
    }));
  } catch (error) { gapRefused = error instanceof ClosedPeriodError; }
  if (!gapRefused) throw new Error("Posting through a later closed period should fail");
  assertEq("rejected backdated receipt preserved cash", await bal(cashAccId), 1500);
  // This suite seeded only a status fixture. The HTTP suite tests real close/reopen postings.
  await db.update(financialPeriodsTable).set({ status: "open" }).where(eq(financialPeriodsTable.id, frozen.id));
  // A date outside all periods can be posted again once the later close is reopened.
  await db.transaction((tx) => syncVoucherLedger(tx, {
    kind: "receipt", voucherId: 9302, paymentMethod: "cash", amountILS: 100, txnDate: "2026-07-15", createdBy: USER,
  }));
  assertEq("cash after a receipt outside any period", await bal(cashAccId), 1600);

  // --- double-entry journal (slice 2): balanced legs, grouped, reversible ----
  console.log("\ndouble-entry journal:");
  const cashBefore = await bal(cashAccId);
  const recvBefore = await bal(receivableAccId);
  // A receipt-shaped entry: cash +250 (credit), receivable −250 (debit). Nets 0.
  const { entryId } = await db.transaction((tx) => postJournalEntry(tx, [
    { accountId: cashAccId, direction: "credit", amountILS: 250 },
    { accountId: receivableAccId, direction: "debit", amountILS: 250 },
  ], { sourceType: "receipt", sourceId: 9401, txnDate: "2026-07-20", createdBy: USER }));
  assertEq("cash after balanced entry (+250)", await bal(cashAccId), cashBefore + 250);
  assertEq("receivable after balanced entry (−250)", await bal(receivableAccId), recvBefore - 250);

  // An unbalanced entry must be rejected before any leg is written.
  let rejected = false;
  try {
    await db.transaction((tx) => postJournalEntry(tx, [
      { accountId: cashAccId, direction: "credit", amountILS: 100 },
      { accountId: receivableAccId, direction: "debit", amountILS: 90 },
    ], { sourceType: "adjustment", sourceId: 9402, txnDate: "2026-07-20", createdBy: USER }));
  } catch { rejected = true; }
  console.log(`  ${rejected ? "✓" : "✗"} an unbalanced entry (Σ ≠ 0) is rejected`);
  if (!rejected) failures++;

  // Reversing the whole entry restores both accounts.
  await db.transaction((tx) => reverseJournalEntry(tx, entryId, { createdBy: USER, reason: "smoke reversal" }));
  assertEq("cash after reversing the entry", await bal(cashAccId), cashBefore);
  assertEq("receivable after reversing the entry", await bal(receivableAccId), recvBefore);

  // --- double-entry contra mapping (slice 3): vouchers + charges post pairs ---
  console.log("\ndouble-entry contra (vouchers + charges):");
  const c0 = await bal(cashAccId), r0 = await bal(receivableAccId), e0 = await bal(expenseAccId), i0 = await bal(incomeAccId);
  // A cash receipt: cash +700 / receivable −700.
  await db.transaction((tx) => syncVoucherLedger(tx, {
    kind: "receipt", voucherId: 9501, paymentMethod: "cash", amountILS: 700, txnDate: "2026-07-21", tenantId: null, createdBy: USER,
  }));
  assertEq("cash after receipt 700", await bal(cashAccId), c0 + 700);
  assertEq("receivable after receipt 700 (−)", await bal(receivableAccId), r0 - 700);
  // A cash payment: cash −250 / expense +250.
  await db.transaction((tx) => syncVoucherLedger(tx, {
    kind: "payment", voucherId: 9502, paymentMethod: "cash", amountILS: 250, txnDate: "2026-07-21", createdBy: USER,
  }));
  assertEq("cash after payment 250", await bal(cashAccId), c0 + 700 - 250);
  assertEq("expense after payment 250 (+)", await bal(expenseAccId), e0 + 250);
  // A rent charge accrual: receivable +900 / income −900.
  await db.transaction((tx) => syncChargeLedger(tx, { chargeId: 9601, tenantId: 1, amountILS: 900, txnDate: "2026-07-01", status: "open", createdBy: USER }));
  assertEq("receivable after charge 900 (+)", await bal(receivableAccId), r0 - 700 + 900);
  assertEq("income after charge 900 (−)", await bal(incomeAccId), i0 - 900);
  // Clear all three → every contra returns to its starting balance.
  await db.transaction((tx) => clearVoucherLedger(tx, "receipt", 9501));
  await db.transaction((tx) => clearVoucherLedger(tx, "payment", 9502));
  await db.transaction((tx) => clearChargeLedger(tx, 9601));
  assertEq("cash restored", await bal(cashAccId), c0);
  assertEq("receivable restored", await bal(receivableAccId), r0);
  assertEq("expense restored", await bal(expenseAccId), e0);
  assertEq("income restored", await bal(incomeAccId), i0);

  console.log(failures === 0 ? "\n✓ ledger smoke passed" : `\n✗ ledger smoke failed (${failures})`);
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
}

async function resolveMirror(legacyId: number): Promise<number> {
  const [a] = await db.select({ id: accountsTable.id }).from(accountsTable).where(eq(accountsTable.legacyBankAccountId, legacyId));
  if (!a) throw new Error("smoke: bank mirror not found");
  return a.id;
}

main().catch(async (e) => {
  console.error("smoke crashed:", e);
  try { await pool.end(); } catch { /* ignore */ }
  process.exit(1);
});
