// ---------------------------------------------------------------------------
// Cheque settle-on-clear + rent-charge auto-reconciliation acceptance smoke.
// Drives the exact two-PR acceptance scenario end to end against a live
// Postgres, calling the same lib functions the routes call (receiptVouchers.ts
// POST, cheques.ts PATCH, rentCharges.ts POST /generate) in the same order and
// under the same locks, so this is a faithful regression guard for both PRs
// together, not just each in isolation:
//
//   1. Register 600 ILS cash + a 500 ILS pending cheque for a tenant with no
//      rent charges yet (both receipts sit fully unallocated).
//   2. Generate two 500 ILS rent charges → reconciliation must settle charge 1
//      in full from the cash and partially settle charge 2 by 100, leaving
//      400 ILS due (the cheque is still pending, so it contributes nothing).
//   3. The cheque clears → the bank account moves by exactly 500 ILS (legacy
//      column AND ledger projection), the receivable drops to 0, and the
//      100 ILS the cheque could not place lands as a bare unallocated credit
//      ("advance") since no open charge remains to absorb it.
//   4. The cheque bounces AFTER having cleared → the bank reverses back to 0,
//      the receivable reverts to exactly 400 (only the cheque's own 400 ILS
//      allocation unwinds — the cash's earlier 100 ILS allocation is
//      untouched), and the transient 100 ILS "advance" disappears, because a
//      bounced cheque's receipt is no longer live credit.
//
//   DATABASE_URL=… tsx src/smoke/acceptanceSmoke.ts
// ---------------------------------------------------------------------------
import {
  db, pool, accountsTable, bankAccountsTable, tenantsTable, unitsTable, contractsTable,
  receiptVouchersTable, chequesTable, financialMovementsTable,
} from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import {
  generateChargesForContract, tenantAmountDueILS, tenantUnallocatedReceipts,
  reconcileTenantCredit, allocateReceiptFIFO, deallocateReceipt, lockTenantReceivables,
} from "../lib/receivables";
import { applyBankDelta, chequeBankContribution } from "../lib/bank";
import { syncVoucherLedger } from "../lib/voucherLedger";
import { syncChargeLedger } from "../lib/chargeLedger";
import { syncChequeLedger } from "../lib/chequeLedger";
import { mirrorBankAccount, SYSTEM_ACCOUNTS } from "../lib/accounts";
import { accountBalanceILS } from "../lib/ledger";

const USER = 1;
let failures = 0;
const assertEq = (label: string, actual: number, expected: number) => {
  const ok = Math.abs(actual - expected) < 0.005;
  console.log(`  ${ok ? "✓" : "✗"} ${label}: ${actual.toFixed(2)} (expect ${expected.toFixed(2)})`);
  if (!ok) failures++;
};

function chequeSettlesReceivable(c: { type: string; status: string; tenantId: number | null; receiptVoucherId: number | null }): boolean {
  return c.type === "incoming" && c.status === "cleared" && c.tenantId != null && c.receiptVoucherId != null;
}

/**
 * Signed balance (credit +, debit −) of the tenant receivable control account,
 * restricted to one tenant via the movements' related party.
 */
async function receivableControlForTenant(tenantId: number): Promise<number> {
  const [row] = await db
    .select({
      bal: sql<string>`coalesce(sum(case when ${financialMovementsTable.direction} = 'credit' then ${financialMovementsTable.amountILS} else -${financialMovementsTable.amountILS} end), 0)`,
    })
    .from(financialMovementsTable)
    .innerJoin(accountsTable, eq(accountsTable.id, financialMovementsTable.accountId))
    .where(and(
      eq(accountsTable.code, SYSTEM_ACCOUNTS.RECEIVABLE),
      eq(financialMovementsTable.status, "posted"),
      eq(financialMovementsTable.relatedPartyType, "tenant"),
      eq(financialMovementsTable.relatedPartyId, tenantId),
    ));
  return Number(row?.bal ?? 0);
}

/**
 * The invariant that nothing checked until the receivable control account was
 * found sitting at −106,676.43 in production while its sub-ledger said +161,000
 * was owed:
 *
 *   control balance = outstanding charges − unallocated tenant credit
 *
 * Both signs legitimately live in that one account — charges credit it, receipts
 * debit it, including receipts taken before any charge exists — so the identity,
 * not the sign, is what must hold. It is asserted here rather than in
 * reconcile-ledger because this scenario is built coherently through the real
 * lib functions, whereas the unit-level suites post against synthetic voucher
 * ids on purpose; the reconciler reports the same figures on any database
 * instead of asserting them.
 *
 * Computed on both sides rather than compared to hardcoded amounts, so it
 * cannot be quietly wrong about what a phase should produce.
 */
async function assertControlTiesToSubLedger(tenantId: number, phase: string): Promise<void> {
  const control = await receivableControlForTenant(tenantId);
  const due = await tenantAmountDueILS(db, tenantId);
  const credit = (await tenantUnallocatedReceipts(db, tenantId)).reduce((s, r) => s + r.leftoverILS, 0);
  assertEq(`${phase} — receivable control ties to its sub-ledger`, control, Math.round((due - credit) * 100) / 100);
}

async function main() {
  await db.execute(sql`insert into users (id,username,password_hash,name,role) values (${USER},'acc','x','Smoke','admin') on conflict (id) do nothing`);
  // The charge accrual needs its two system accounts. Seeded idempotently so
  // this suite runs on a freshly migrated database on its own, not only after
  // whichever earlier suite happened to create them.
  for (const [type, code, name] of [
    ["asset", SYSTEM_ACCOUNTS.RECEIVABLE, "ذمم مدينة — مستأجرون"],
    ["income", SYSTEM_ACCOUNTS.RENT_INCOME, "إيراد الإيجار"],
  ] as const) {
    await db.execute(sql`insert into accounts (type, code, name, is_system, currency, opening_balance_ils, opening_source) values (${type}, ${code}, ${name}, true, 'ILS', '0', 'acceptance smoke') on conflict (code) do nothing`);
  }
  const [t] = await db.insert(tenantsTable).values({ name: "مستأجر القبول", phone: "0" }).returning();
  const [u] = await db.insert(unitsTable).values({ unitNumber: "ACC-A1", type: "apartment", area: "80", floor: "2", status: "occupied" } as typeof unitsTable.$inferInsert).returning();
  const [c] = await db.insert(contractsTable).values({
    contractNumber: "ACC-C1", tenantId: t.id, unitId: u.id,
    startDate: "2026-01-01", endDate: "2026-12-31",
    rentAmount: "500", currency: "ILS", exchangeRate: "1", rentAmountILS: "500",
    paymentFrequency: "monthly", status: "active",
  }).returning();
  const [bank] = await db.insert(bankAccountsTable).values({
    bankName: "بنك القبول", accountNumber: "ACC-1", accountName: "جاري", currency: "ILS",
  }).returning();
  await mirrorBankAccount(db, bank);
  const [mirror] = await db.select({ id: accountsTable.id }).from(accountsTable).where(eq(accountsTable.legacyBankAccountId, bank.id));
  const bankMirrorId = mirror.id;

  console.log("acceptance smoke (cheque settle-on-clear + rent-charge reconciliation)\n");

  // --- 1. 600 ILS cash + a 500 ILS pending cheque, no charges yet ----------
  const [r1] = await db.insert(receiptVouchersTable).values({
    voucherNumber: "ACC-R1", date: "2026-01-01", payerName: "م", tenantId: t.id,
    amount: "600", currency: "ILS", exchangeRate: "1", amountILS: "600", paymentMethod: "cash",
  }).returning();
  await db.transaction(async (tx) => {
    await lockTenantReceivables(tx, t.id);
    await allocateReceiptFIFO(tx, { receiptVoucherId: r1.id, tenantId: t.id, amountILS: 600 });
    await syncVoucherLedger(tx, { kind: "receipt", voucherId: r1.id, paymentMethod: "cash", amountILS: 600, txnDate: r1.date, tenantId: t.id, createdBy: USER });
  });

  const [r2] = await db.insert(receiptVouchersTable).values({
    voucherNumber: "ACC-R2", date: "2026-01-01", payerName: "م", tenantId: t.id,
    amount: "500", currency: "ILS", exchangeRate: "1", amountILS: "500", paymentMethod: "cheque",
    chequeNumber: "CHQ-1", bankName: "بنك الساحب", chequeDate: "2026-01-01", dueDate: "2026-01-20", bankAccountId: bank.id,
  }).returning();
  const [cheque] = await db.insert(chequesTable).values({
    chequeNumber: "CHQ-1", type: "incoming", amount: "500", currency: "ILS", exchangeRate: "1", amountILS: "500",
    bankName: "بنك الساحب", chequeDate: "2026-01-01", dueDate: "2026-01-20", status: "pending", drawerName: "م",
    tenantId: t.id, bankAccountId: bank.id, receiptVoucherId: r2.id,
  }).returning();
  await db.transaction(async (tx) => {
    await syncVoucherLedger(tx, { kind: "receipt", voucherId: r2.id, paymentMethod: "cheque", amountILS: 500, txnDate: r2.date, tenantId: t.id, createdBy: USER });
    await syncChequeLedger(tx, { chequeId: cheque.id, type: "incoming", status: "pending", amountILS: 500, bankAccountId: bank.id, txnDate: cheque.dueDate, tenantId: t.id, createdBy: USER });
  });
  assertEq("due before any charge exists (nothing to settle against)", await tenantAmountDueILS(db, t.id), 0);
  assertEq("bank untouched while the cheque is pending", await accountBalanceILS(db, bankMirrorId), 0);

  // --- 2. generate two 500 ILS charges → auto-reconcile the 600 cash -------
  const created = await db.transaction(async (tx) => {
    await lockTenantReceivables(tx, t.id);
    const rows = await generateChargesForContract(tx, c, "2026-02-01", USER);
    // The route posts the accrual entry (DR income / CR receivable) for each
    // new charge before reconciling (rentCharges.ts POST /generate). This
    // scenario used to skip that loop, so the charge side of the ledger was
    // never exercised here and the receivable control account stayed empty
    // while the sub-ledger filled up — the exact divergence the assertion
    // below exists to catch. Mirror the route.
    for (const row of rows) {
      await syncChargeLedger(tx, { chargeId: row.id, tenantId: row.tenantId, amountILS: row.amountILS, txnDate: row.dueDate, status: row.status, kind: row.kind, createdBy: USER });
    }
    await reconcileTenantCredit(tx, t.id);
    return rows;
  });
  assertEq("two monthly charges generated", created.length, 2);
  assertEq("due after generation: charge 1 settled, charge 2 settled by 100 → 400 left", await tenantAmountDueILS(db, t.id), 400);
  await assertControlTiesToSubLedger(t.id, "after generation");

  // --- 3. the cheque clears -------------------------------------------------
  await db.transaction(async (tx) => {
    const oldContribution = chequeBankContribution(cheque.type, "pending", 500);
    const newContribution = chequeBankContribution(cheque.type, "cleared", 500);
    if (oldContribution !== 0) await applyBankDelta(tx, { bankAccountId: bank.id }, -oldContribution);
    if (newContribution !== 0) await applyBankDelta(tx, { bankAccountId: bank.id }, newContribution);
    await tx.update(chequesTable).set({ status: "cleared" }).where(eq(chequesTable.id, cheque.id));
    await syncChequeLedger(tx, { chequeId: cheque.id, type: "incoming", status: "cleared", amountILS: 500, bankAccountId: bank.id, txnDate: cheque.dueDate, tenantId: t.id, createdBy: USER });
    const wasSettling = chequeSettlesReceivable({ ...cheque, status: "pending" });
    const nowSettling = chequeSettlesReceivable({ ...cheque, status: "cleared" });
    if (wasSettling !== nowSettling) {
      await lockTenantReceivables(tx, t.id);
      await allocateReceiptFIFO(tx, { receiptVoucherId: r2.id, tenantId: t.id, amountILS: 500 });
      await tx.update(tenantsTable).set({ balance: sql`${tenantsTable.balance} + 500` }).where(eq(tenantsTable.id, t.id));
    }
  });
  assertEq("bank (legacy) +500 after clearing", await db.select({ b: bankAccountsTable.balanceILS }).from(bankAccountsTable).where(eq(bankAccountsTable.id, bank.id)).then((r) => Number(r[0].b)), 500);
  assertEq("bank (ledger projection) +500 after clearing", await accountBalanceILS(db, bankMirrorId), 500);
  assertEq("receivable fully settled: 400 due − 400 from the cheque = 0", await tenantAmountDueILS(db, t.id), 0);
  const creditsAfterClear = await tenantUnallocatedReceipts(db, t.id);
  assertEq("exactly one unallocated receipt remains (the cheque's 100 ILS advance)", creditsAfterClear.length, 1);
  assertEq("that advance is 100 ILS", creditsAfterClear[0]?.leftoverILS ?? -1, 100);
  await assertControlTiesToSubLedger(t.id, "after the cheque clears");

  // --- 4. the cheque bounces AFTER having cleared --------------------------
  await db.transaction(async (tx) => {
    const oldContribution = chequeBankContribution(cheque.type, "cleared", 500);
    const newContribution = chequeBankContribution(cheque.type, "bounced", 500);
    if (oldContribution !== 0) await applyBankDelta(tx, { bankAccountId: bank.id }, -oldContribution);
    if (newContribution !== 0) await applyBankDelta(tx, { bankAccountId: bank.id }, newContribution);
    await tx.update(chequesTable).set({ status: "bounced" }).where(eq(chequesTable.id, cheque.id));
    await syncChequeLedger(tx, { chequeId: cheque.id, type: "incoming", status: "bounced", amountILS: 500, bankAccountId: bank.id, txnDate: cheque.dueDate, tenantId: t.id, createdBy: USER });
    const wasSettling = chequeSettlesReceivable({ ...cheque, status: "cleared" });
    const nowSettling = chequeSettlesReceivable({ ...cheque, status: "bounced" });
    if (wasSettling !== nowSettling) {
      await lockTenantReceivables(tx, t.id);
      await deallocateReceipt(tx, r2.id);
      await tx.update(tenantsTable).set({ balance: sql`${tenantsTable.balance} - 500` }).where(eq(tenantsTable.id, t.id));
    }
  });
  assertEq("bank (legacy) back to 0 after the bounce", await db.select({ b: bankAccountsTable.balanceILS }).from(bankAccountsTable).where(eq(bankAccountsTable.id, bank.id)).then((r) => Number(r[0].b)), 0);
  assertEq("bank (ledger projection) back to 0 after the bounce", await accountBalanceILS(db, bankMirrorId), 0);
  assertEq("receivable reverts to exactly 400 (only the cheque's own 400 unwinds)", await tenantAmountDueILS(db, t.id), 400);
  const creditsAfterBounce = await tenantUnallocatedReceipts(db, t.id);
  assertEq("the 100 ILS advance disappears (the bounced cheque's receipt is no longer live)", creditsAfterBounce.length, 0);
  await assertControlTiesToSubLedger(t.id, "after the bounce");

  console.log(failures === 0 ? "\n✓ acceptance smoke passed" : `\n✗ acceptance smoke failed (${failures})`);
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error("smoke crashed:", e);
  try { await pool.end(); } catch { /* ignore */ }
  process.exit(1);
});
