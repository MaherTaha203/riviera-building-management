// Reports smoke (Phase 2, slice 5). Verifies the double-entry reports honour the
// accounting identities: the trial balance foots, revenue flows through to net
// income, and the balance sheet balances (Assets = Liabilities + Equity + net
// income). Self-seeds its chart of accounts so it can run against a freshly
// migrated DB (CI runs migrate, not provision).
//   DATABASE_URL=… tsx src/smoke/reportsCheck.ts
import { db, pool, accountsTable } from "@workspace/db";
import { sql } from "drizzle-orm";
import { syncChargeLedger } from "../lib/chargeLedger";
import { syncVoucherLedger } from "../lib/voucherLedger";
import { checkHistoricalReports } from "./historicalReports";
import { trialBalance, incomeStatement, balanceSheet, agingReport } from "../lib/reports";
import { resolveCashAccountId, SYSTEM_ACCOUNTS } from "../lib/accounts";

async function main() {
  await db.execute(sql`insert into users (id,username,password_hash,name,role) values (1,'chk','x','Chk','admin') on conflict (id) do nothing`);
  // Seed the chart the postings need (idempotent; CI runs migrate, not provision).
  if ((await resolveCashAccountId(db)) == null) {
    await db.insert(accountsTable).values({ kind: "cash", type: "asset", code: SYSTEM_ACCOUNTS.CASH, name: "الصندوق الرئيسي", currency: "ILS", openingBalanceILS: "0", openingSource: "reports smoke" });
  }
  for (const [type, code, name] of [
    ["asset", SYSTEM_ACCOUNTS.RECEIVABLE, "ذمم مدينة — مستأجرون"],
    ["income", SYSTEM_ACCOUNTS.RENT_INCOME, "إيراد الإيجار"],
    ["expense", SYSTEM_ACCOUNTS.EXPENSES, "المصروفات"],
    ["equity", SYSTEM_ACCOUNTS.OPENING_EQUITY, "رصيد افتتاحي"],
  ] as const) {
    await db.execute(sql`insert into accounts (type, code, name, is_system, currency, opening_balance_ils, opening_source) values (${type}, ${code}, ${name}, true, 'ILS', '0', 'reports smoke') on conflict (code) do nothing`);
  }
  // Accrue rent 900, then collect 500 cash. The source ids are deliberately
  // out of range of any real row (as in the ledger and closing smokes): this
  // suite exercises the reports over the ledger alone and creates no charge or
  // voucher rows, and ids 1/1 collided with rows another suite had created in
  // the shared CI database, which made the per-charge bridge check in
  // reconcile:ledger compare this suite's 900 against that charge's 1000.
  await db.transaction((tx) => syncChargeLedger(tx, { chargeId: 970001, tenantId: 1, amountILS: 900, txnDate: "2026-03-01", status: "open", createdBy: 1 }));
  await db.transaction((tx) => syncVoucherLedger(tx, { kind: "receipt", voucherId: 970001, paymentMethod: "cash", amountILS: 500, txnDate: "2026-03-05", tenantId: 1, createdBy: 1 }));

  const tb = await trialBalance(db);
  const is = await incomeStatement(db, "2026-01-01", "2026-12-31");
  const bs = await balanceSheet(db);
  console.log("Trial balance: debit", tb.totalDebit, "credit", tb.totalCredit, "balanced", tb.balanced);
  console.log("Income statement: revenue", is.totalRevenue, "expenses", is.totalExpenses, "net", is.netIncome);
  console.log("Balance sheet: assets", bs.totalAssets, "L+E+NI", bs.totalLiabilitiesAndEquity, "netIncome", bs.netIncome, "balanced", bs.balanced);

  let fail = 0;
  const chk = (label: string, cond: boolean) => { console.log(`  ${cond ? "✓" : "✗"} ${label}`); if (!cond) fail++; };
  chk("trial balance foots", tb.balanced);
  chk("revenue = 900", Math.abs(is.totalRevenue - 900) < 0.005);
  chk("expenses = 0", Math.abs(is.totalExpenses) < 0.005);
  chk("net income = 900", Math.abs(is.netIncome - 900) < 0.005);
  // The tenant receivable is presented split, not netted: its asset half is
  // what tenants still owe, its liability half is what they have paid in
  // advance. Asserting a single total for assets only held while the two were
  // offset against each other inside one control account — and it was that
  // offsetting which let production show a NEGATIVE asset line of −106,676.43
  // while the sub-ledger said +161,000 was owed.
  //
  // So this now asserts the split itself, which is both stronger and
  // independent of what other suites have left in the shared database: the two
  // halves must reconstruct the control balance exactly, neither half may be
  // negative, and the sheet must still foot.
  const split = bs.receivableSplit;
  chk("receivable is presented split, not netted", split != null);
  if (split) {
    chk(
      `split reconstructs the control balance (${split.grossReceivableILS} − ${split.tenantAdvancesILS} = ${split.controlBalanceILS})`,
      Math.abs((split.grossReceivableILS - split.tenantAdvancesILS) - split.controlBalanceILS) < 0.005,
    );
    chk("neither half of the receivable is negative", split.grossReceivableILS >= -0.005 && split.tenantAdvancesILS >= -0.005);
    chk("gross receivable ties to the aging report total", Math.abs(split.grossReceivableILS - (await agingReport(db)).totals.total) < 0.005);
    // Un-netting must move the advances and nothing else: subtract them again
    // and the asset total is exactly what it was before this change (900, the
    // figure the previous single-total assertion pinned). That keeps the old
    // coverage intact while pinning the size of the reclassification.
    chk(
      `assets less the reclassified advances is unchanged (${bs.totalAssets} − ${split.tenantAdvancesILS} = 900)`,
      Math.abs(bs.totalAssets - split.tenantAdvancesILS - 900) < 0.005,
    );
  }
  chk("balance sheet balances", bs.balanced);
  chk("net income folded into equity side = 900", Math.abs(bs.netIncome - 900) < 0.005);
  await checkHistoricalReports();
  console.log(fail === 0 ? "\n✓ reports check passed" : `\n✗ reports check failed (${fail})`);
  await pool.end();
  process.exit(fail === 0 ? 0 : 1);
}
main().catch(async (e) => { console.error(e); try { await pool.end(); } catch {} process.exit(1); });
