// Run by smoke:reports on the disposable CI database.
import assert from "node:assert/strict";
import { accountsTable, db } from "@workspace/db";
import { eq } from "drizzle-orm";
import { postJournalEntry } from "../lib/ledger";
import { readReport } from "../lib/reportRead";
import { accountLedger, agingReport, balanceSheet, trialBalance } from "../lib/reports";
import { requireSystemAccountId, SYSTEM_ACCOUNTS } from "../lib/accounts";

export async function checkHistoricalReports() {
  const rollback = new Error("discard historical report fixture");
  await assert.rejects(db.transaction(async tx => {
    const [account] = await tx.insert(accountsTable).values({
      type: "asset", name: "ACC04 QA", openingBalanceILS: "250.25", openingDate: "1901-03-10",
    }).returning();
    const equity = await requireSystemAccountId(tx, SYSTEM_ACCOUNTS.OPENING_EQUITY);
    const receivable = await requireSystemAccountId(tx, SYSTEM_ACCOUNTS.RECEIVABLE);
    const income = await requireSystemAccountId(tx, SYSTEM_ACCOUNTS.RENT_INCOME);
    await postJournalEntry(tx, [
      { accountId: receivable, direction: "credit", amountILS: 100 },
      { accountId: income, direction: "debit", amountILS: 100 },
    ], { sourceType: "rent_charge", txnDate: "1901-01-01" });
    await postJournalEntry(tx, [
      { accountId: account.id, direction: "credit", amountILS: 40 },
      { accountId: receivable, direction: "debit", amountILS: 40 },
    ], { sourceType: "receipt", txnDate: "1901-02-01" });

    const january = await balanceSheet(tx, "1901-01-31");
    assert.equal(january.assets.find(a => a.accountId === receivable)?.amount, 100);
    assert.equal(january.receivableSplit, undefined);
    assert.ok(january.receivableNote);
    assert.ok(january.balanced);
    const february = await balanceSheet(tx, "1901-02-01");
    assert.equal(february.assets.find(a => a.accountId === receivable)?.amount, 60);
    assert.equal(february.assets.find(a => a.accountId === account.id)?.amount, 40);
    assert.ok(february.balanced);
    await assert.rejects(agingReport(tx, "1901-01-31"), { status: 422 });

    const before = await accountLedger(tx, account.id, undefined, "1901-03-09");
    assert.equal(before?.openingBalance, 0);
    assert.equal(before?.closingBalance, 40);
    const on = await accountLedger(tx, account.id, "1901-03-10", "1901-03-10");
    assert.equal(on?.openingBalance, 40);
    assert.equal(on?.entries[0]?.sourceType, "documented_opening");
    assert.equal(on?.entries[0]?.debit, 250.25);
    assert.equal(on?.closingBalance, 290.25);
    const after = await accountLedger(tx, account.id, "1901-03-11");
    assert.equal(after?.openingBalance, 290.25);
    assert.equal(after?.entries.length, 0);
    const tb = await trialBalance(tx, "1901-03-10");
    assert.equal(tb.lines.find(line => line.accountId === account.id)?.debit, 290.25);
    const equityLedger = await accountLedger(tx, equity, undefined, "1901-03-10");
    const equityLine = tb.lines.find(line => line.accountId === equity);
    assert.equal(equityLedger?.closingBalance, (equityLine?.debit ?? 0) - (equityLine?.credit ?? 0));
    assert.ok(tb.balanced);
    throw rollback;
  }), error => error === rollback);

  // Two real connections: a committed writer must be invisible to the active
  // report and visible to the next report. No timing assumptions or sleeps.
  const [account] = await db.insert(accountsTable).values({ type: "asset", name: "ACC04 snapshot QA" }).returning();
  const balance = async (tx: Parameters<Parameters<typeof readReport>[0]>[0]) =>
    (await tx.select().from(accountsTable).where(eq(accountsTable.id, account.id)))[0].openingBalanceILS;
  try {
    await readReport(async tx => {
      assert.equal(Number(await balance(tx)), 0);
      await db.update(accountsTable).set({ openingBalanceILS: "17.25" }).where(eq(accountsTable.id, account.id));
      assert.equal(Number(await balance(tx)), 0);
    });
    assert.equal(Number(await readReport(balance)), 17.25);
  } finally {
    await db.delete(accountsTable).where(eq(accountsTable.id, account.id));
  }
  console.log("✓ dated openings, equity, receivable control and concurrent report snapshot");
}
