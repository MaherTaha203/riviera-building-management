// ---------------------------------------------------------------------------
// Financial reports (Phase 2). Read-only projections over the double-entry
// ledger (financial_movements + the chart of accounts). Nothing here writes.
//
// Sign model (see ledger.ts / accounts.ts): a movement's signed effect is
// credit +, debit −. That is a consistent, UNIVERSAL inversion of standard
// accounting debit/credit (my "credit" = a standard debit, my "debit" = a
// standard credit), so an account's signed balance B = opening + Σ signedDelta
// already equals its standard debit-positive balance:
//   B > 0 → a net debit balance (assets, expenses)
//   B < 0 → a net credit balance (liabilities, equity, income)
// Account openings are stored on the account row (not as movements); the report
// treats each as an opening entry against Opening Balance Equity (code 3900) so
// the sheet always foots.
// ---------------------------------------------------------------------------
import { db, accountsTable, financialMovementsTable, rentChargesTable, tenantsTable, usersTable } from "@workspace/db";
import { and, asc, desc, eq, gte, lt, lte, ne, sql } from "drizzle-orm";
import { accountNormalBalance } from "@workspace/db";
import { SYSTEM_ACCOUNTS } from "./accounts";
import { effectiveVoucherMovements } from "./effectiveVoucherMovements";

type Exec = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface TrialBalanceLine {
  accountId: number;
  code: string | null;
  name: string;
  type: string;
  normalBalance: "debit" | "credit";
  debit: number;   // standard debit column (≥ 0)
  credit: number;  // standard credit column (≥ 0)
}

export interface TrialBalance {
  asOf: string | null;
  lines: TrialBalanceLine[];
  totalDebit: number;
  totalCredit: number;
  balanced: boolean;
}

/**
 * Per-account movement aggregate up to `asOf` (inclusive), in the storage
 * convention: credit = Σ amount of 'credit' movements, debit = Σ 'debit'.
 */
async function movementAggByAccount(exec: Exec, range: { from?: string; to?: string; excludeClosing?: boolean } = {}): Promise<Map<number, { credit: number; debit: number }>> {
  const conds = [eq(financialMovementsTable.status, "posted")];
  if (range.excludeClosing) conds.push(ne(financialMovementsTable.sourceType, "closing"));
  if (range.from) conds.push(gte(financialMovementsTable.txnDate, range.from));
  if (range.to) conds.push(lte(financialMovementsTable.txnDate, range.to));
  const rows = await exec
    .select({
      accountId: financialMovementsTable.accountId,
      credit: sql<string>`coalesce(sum(${financialMovementsTable.amountILS}) filter (where ${financialMovementsTable.direction} = 'credit'), 0)`,
      debit: sql<string>`coalesce(sum(${financialMovementsTable.amountILS}) filter (where ${financialMovementsTable.direction} = 'debit'), 0)`,
    })
    .from(financialMovementsTable)
    .where(and(...conds))
    .groupBy(financialMovementsTable.accountId);
  const map = new Map<number, { credit: number; debit: number }>();
  for (const r of rows) map.set(r.accountId, { credit: Number(r.credit), debit: Number(r.debit) });
  return map;
}

function signedOpening(account: typeof accountsTable.$inferSelect): number {
  const sign = accountNormalBalance(account.type) === "debit" ? 1 : -1;
  return sign * Number(account.openingBalanceILS);
}

/**
 * Standard debit-positive balance of every account = opening (on its normal
 * side) + Σ signedDelta of posted movements. Openings are offset into Opening
 * Balance Equity (3900) so Σ over all accounts is zero. Returns a Map id→balance.
 */
export async function standardBalances(exec: Exec = db, asOf?: string): Promise<Map<number, number>> {
  const accounts = await exec.select().from(accountsTable);
  const agg = await movementAggByAccount(exec, { to: asOf });
  const out = new Map<number, number>();
  let openingOffset = 0;
  let equityId: number | null = null;
  for (const a of accounts) {
    if (a.code === SYSTEM_ACCOUNTS.OPENING_EQUITY) equityId = a.id;
    const m = agg.get(a.id) ?? { credit: 0, debit: 0 };
    const fromMovements = m.credit - m.debit; // std debit-positive
    const openingContribution = asOf && a.openingDate && a.openingDate > asOf ? 0 : signedOpening(a);
    openingOffset += openingContribution;
    out.set(a.id, round2(fromMovements + openingContribution));
  }
  // Balance the opening entries against Opening Balance Equity so the sheet foots.
  if (equityId != null && Math.abs(openingOffset) >= 0.005) {
    out.set(equityId, round2((out.get(equityId) ?? 0) - openingOffset));
  }
  return out;
}

/** Trial balance: every account's balance split into standard debit/credit columns. */
export async function trialBalance(exec: Exec = db, asOf?: string): Promise<TrialBalance> {
  const accounts = await exec.select().from(accountsTable).orderBy(accountsTable.code, accountsTable.id);
  const balances = await standardBalances(exec, asOf);
  const lines: TrialBalanceLine[] = [];
  let totalDebit = 0, totalCredit = 0;
  for (const a of accounts) {
    const bal = balances.get(a.id) ?? 0;
    const debit = bal > 0 ? bal : 0;
    const credit = bal < 0 ? -bal : 0;
    if (debit === 0 && credit === 0) continue; // omit zero-balance accounts
    totalDebit = round2(totalDebit + debit);
    totalCredit = round2(totalCredit + credit);
    lines.push({
      accountId: a.id, code: a.code, name: a.name, type: a.type,
      normalBalance: accountNormalBalance(a.type), debit, credit,
    });
  }
  return {
    asOf: asOf ?? null,
    lines,
    totalDebit,
    totalCredit,
    balanced: Math.abs(totalDebit - totalCredit) < 0.005,
  };
}

// ─── Income statement ───────────────────────────────────────────────────────

export interface StatementLine {
  accountId: number;
  code: string | null;
  name: string;
  amount: number; // positive figure on the statement (revenue or expense)
}

export interface IncomeStatement {
  from: string | null;
  to: string | null;
  revenue: StatementLine[];
  expenses: StatementLine[];
  totalRevenue: number;
  totalExpenses: number;
  netIncome: number;
}

/**
 * Income statement over [from, to] (inclusive). Revenue = period activity on
 * income accounts (debit − credit, since income accrues on the debit side under
 * the storage convention); expenses = activity on expense accounts (credit −
 * debit). Both presented as positive figures. netIncome = revenue − expenses.
 */
export async function incomeStatement(exec: Exec = db, from?: string, to?: string): Promise<IncomeStatement> {
  const accounts = await exec.select().from(accountsTable).orderBy(accountsTable.code, accountsTable.id);
  // Closing transfers earnings into equity; it is not revenue or expense activity.
  const agg = await movementAggByAccount(exec, { from, to, excludeClosing: true });
  const revenue: StatementLine[] = [];
  const expenses: StatementLine[] = [];
  let totalRevenue = 0, totalExpenses = 0;
  for (const a of accounts) {
    const m = agg.get(a.id) ?? { credit: 0, debit: 0 };
    if (a.type === "income") {
      const amount = round2(m.debit - m.credit);
      if (amount === 0) continue;
      revenue.push({ accountId: a.id, code: a.code, name: a.name, amount });
      totalRevenue = round2(totalRevenue + amount);
    } else if (a.type === "expense") {
      const amount = round2(m.credit - m.debit);
      if (amount === 0) continue;
      expenses.push({ accountId: a.id, code: a.code, name: a.name, amount });
      totalExpenses = round2(totalExpenses + amount);
    }
  }
  return {
    from: from ?? null, to: to ?? null,
    revenue, expenses, totalRevenue, totalExpenses,
    netIncome: round2(totalRevenue - totalExpenses),
  };
}

// ─── Balance sheet ──────────────────────────────────────────────────────────

export interface BalanceSheet {
  asOf: string | null;
  assets: StatementLine[];
  liabilities: StatementLine[];
  equity: StatementLine[];
  totalAssets: number;
  totalLiabilities: number;
  totalEquity: number;          // equity accounts only
  netIncome: number;            // current earnings not yet closed to equity
  totalLiabilitiesAndEquity: number;
  balanced: boolean;
  receivableNote?: string;
  /** Set when the tenant receivable was reclassified; see reclassifyReceivable. */
  receivableSplit?: { grossReceivableILS: number; tenantAdvancesILS: number; controlBalanceILS: number };
}

/**
 * The tenant receivable (1100) is a control account carrying both signs at
 * once, and presenting it raw is wrong in both directions.
 *
 * Every rent charge credits it and every tenant receipt debits it — including
 * receipts taken before any charge exists to absorb them. So in production it
 * held +171,000 of real receivables against −277,676.43 of collections and
 * netted to −106,676.43: a single asset line showing NEGATIVE, while the
 * receivables sub-ledger said +161,000 was owed. Money a tenant has paid in
 * advance is not a negative asset, it is a liability — rent owed as occupancy,
 * not cash owed back — and netting the two understates both the asset and the
 * liability on the face of the balance sheet.
 *
 * This splits the control balance for presentation, the way a reclassification
 * entry would at a reporting date:
 *
 *   asset     = Σ outstanding non-cancelled charges  (what tenants still owe)
 *   liability = asset − control balance              (tenant advances)
 *
 * The liability is deliberately the RESIDUAL rather than an independent sum of
 * unallocated receipts. That keeps the split exact by construction, so the
 * sheet still foots no matter what else sits in the account — a receipt
 * recorded against no tenant at all, for instance, which no per-tenant sum
 * would ever see. The reconciler reports those separately instead.
 *
 * Nothing is re-posted: the ledger is untouched and remains the record. Only
 * the presentation stops offsetting an asset against a liability.
 */
async function reclassifyReceivable(exec: Exec, controlBalance: number): Promise<{ asset: number; liability: number }> {
  const [row] = await exec
    .select({
      due: sql<string>`coalesce(sum(${rentChargesTable.amountILS} - ${rentChargesTable.allocatedILS}), 0)`,
    })
    .from(rentChargesTable)
    .where(ne(rentChargesTable.status, "cancelled"));
  const asset = round2(Number(row?.due ?? 0));
  return { asset, liability: round2(asset - controlBalance) };
}

/**
 * Balance sheet as of a date. Assets carry their standard debit balance (B);
 * liabilities and equity their credit balance (−B), presented positive. Income
 * and expense accounts are folded into a single "current earnings" (net income
 * to date) equity figure since they are not closed to retained earnings until
 * period end. Assets = Liabilities + Equity + net income (identity from the
 * footing trial balance).
 */
export async function balanceSheet(exec: Exec = db, asOf?: string): Promise<BalanceSheet> {
  const accounts = await exec.select().from(accountsTable).orderBy(accountsTable.code, accountsTable.id);
  const balances = await standardBalances(exec, asOf);
  const assets: StatementLine[] = [];
  const liabilities: StatementLine[] = [];
  const equity: StatementLine[] = [];
  let totalAssets = 0, totalLiabilities = 0, totalEquity = 0, netIncome = 0;
  let receivableNote: string | undefined;
  let receivableSplit: BalanceSheet["receivableSplit"];
  for (const a of accounts) {
    const b = balances.get(a.id) ?? 0;
    if (a.type === "asset") {
      // The tenant receivable is split into its asset and liability halves
      // rather than shown netted; see reclassifyReceivable.
      if (a.code === SYSTEM_ACCOUNTS.RECEIVABLE) {
        if (asOf) {
          // The control is dated. FIFO links are mutable and can be deleted.
          receivableNote = "تعرض هذه الميزانية صافي حساب ذمم المستأجرين في تاريخ التقرير. سجل التخصيص لا يثبت الفصل التاريخي بين إجمالي الذمم والدفعات المقدمة، ولذلك تظهر مجاميع الأصول والخصوم على أساس الصافي.";
          const line = { accountId: a.id, code: a.code, name: "صافي حساب ذمم المستأجرين", amount: Math.abs(b) };
          if (b > 0) {
            assets.push(line);
            totalAssets = round2(totalAssets + b);
          } else if (b < 0) {
            liabilities.push(line);
            totalLiabilities = round2(totalLiabilities - b);
          }
          continue;
        }
        const split = await reclassifyReceivable(exec, b);
        receivableSplit = { grossReceivableILS: split.asset, tenantAdvancesILS: split.liability, controlBalanceILS: round2(b) };
        if (Math.abs(split.asset) >= 0.005) {
          assets.push({ accountId: a.id, code: a.code, name: a.name, amount: split.asset });
          totalAssets = round2(totalAssets + split.asset);
        }
        if (Math.abs(split.liability) >= 0.005) {
          liabilities.push({ accountId: a.id, code: a.code, name: "دفعات مقدمة من مستأجرين", amount: split.liability });
          totalLiabilities = round2(totalLiabilities + split.liability);
        }
        continue;
      }
      if (b === 0) continue;
      assets.push({ accountId: a.id, code: a.code, name: a.name, amount: b });
      totalAssets = round2(totalAssets + b);
    } else if (a.type === "liability") {
      const amount = round2(-b);
      if (amount === 0) continue;
      liabilities.push({ accountId: a.id, code: a.code, name: a.name, amount });
      totalLiabilities = round2(totalLiabilities + amount);
    } else if (a.type === "equity") {
      const amount = round2(-b);
      if (amount === 0) continue;
      equity.push({ accountId: a.id, code: a.code, name: a.name, amount });
      totalEquity = round2(totalEquity + amount);
    } else {
      // income (b < 0 → revenue) and expense (b > 0) fold into net income = −B.
      netIncome = round2(netIncome - b);
    }
  }
  const totalLiabilitiesAndEquity = round2(totalLiabilities + totalEquity + netIncome);
  return {
    asOf: asOf ?? null,
    assets, liabilities, equity,
    totalAssets, totalLiabilities, totalEquity, netIncome,
    totalLiabilitiesAndEquity,
    balanced: Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.005,
    receivableSplit, receivableNote,
  };
}

// ─── Account ledger (statement of one account's movements) ───────────────────

export interface AccountLedgerEntry {
  id: number;
  txnDate: string;
  sourceType: string;
  sourceId: number | null;
  entryId: string | null;
  reference: string | null;
  reason: string | null;
  status: string;
  debit: number;   // standard debit column (a 'credit' storage movement)
  credit: number;  // standard credit column (a 'debit' storage movement)
  balance: number; // running standard (debit-positive) balance after this row
}

export interface AccountLedger {
  accountId: number;
  code: string | null;
  name: string;
  type: string;
  from: string | null;
  to: string | null;
  openingBalance: number;  // standard balance before the window
  closingBalance: number;
  entries: AccountLedgerEntry[];
}

/**
 * Statement of a single account: its movements within [from, to] with a running
 * standard (debit-positive) balance. The opening balance carries the account's
 * documented opening plus every movement strictly before `from`, so the running
 * balance is continuous. A storage 'credit' shows in the debit column and a
 * storage 'debit' in the credit column (the universal inversion).
 */
export async function accountLedger(
  exec: Exec = db,
  accountId: number,
  from?: string,
  to?: string,
): Promise<AccountLedger | null> {
  const [acc] = await exec.select().from(accountsTable).where(eq(accountsTable.id, accountId));
  if (!acc) return null;

  // Opening balance = documented opening (on its normal side) + signed sum of
  // everything strictly before the window.
  // Equity 3900 mirrors each documented opening, including its effective date.
  const isOpeningEquity = acc.code === SYSTEM_ACCOUNTS.OPENING_EQUITY;
  const openingAccounts = isOpeningEquity
    ? await exec.select().from(accountsTable).where(ne(accountsTable.id, acc.id))
    : [acc];
  let opening = 0;
  const datedOpenings: AccountLedgerEntry[] = [];
  for (const account of openingAccounts) {
    const amount = signedOpening(account) * (isOpeningEquity ? -1 : 1);
    if (!amount || (to && account.openingDate && account.openingDate > to)) continue;
    if (!account.openingDate || (from && account.openingDate < from)) {
      opening += amount;
    } else {
      datedOpenings.push({
        id: -account.id, txnDate: account.openingDate, sourceType: "documented_opening",
        sourceId: account.id, entryId: null, reference: account.openingSource, reason: account.name,
        status: "documented", debit: Math.max(0, amount), credit: Math.max(0, -amount), balance: 0,
      });
    }
  }
  if (from) {
    const [pre] = await exec
      .select({
        credit: sql<string>`coalesce(sum(${financialMovementsTable.amountILS}) filter (where ${financialMovementsTable.direction}='credit'),0)`,
        debit: sql<string>`coalesce(sum(${financialMovementsTable.amountILS}) filter (where ${financialMovementsTable.direction}='debit'),0)`,
      })
      .from(financialMovementsTable)
      .where(and(
        eq(financialMovementsTable.accountId, accountId),
        eq(financialMovementsTable.status, "posted"),
        lt(financialMovementsTable.txnDate, from),
      ));
    opening = round2(opening + Number(pre?.credit ?? 0) - Number(pre?.debit ?? 0));
  } else {
    opening = round2(opening);
  }

  const conds = [eq(financialMovementsTable.accountId, accountId), eq(financialMovementsTable.status, "posted")];
  if (from) conds.push(gte(financialMovementsTable.txnDate, from));
  if (to) conds.push(lte(financialMovementsTable.txnDate, to));
  const rows = await exec
    .select()
    .from(financialMovementsTable)
    .where(and(...conds))
    .orderBy(asc(financialMovementsTable.txnDate), asc(financialMovementsTable.id));

  let balance = opening;
  const entries: AccountLedgerEntry[] = effectiveVoucherMovements(rows).map((m) => {
    const isCredit = m.direction === "credit";
    const amt = Number(m.amountILS);
    return {
      id: m.id, txnDate: m.txnDate, sourceType: m.sourceType, sourceId: m.sourceId,
      entryId: m.entryId, reference: m.reference, reason: m.reason, status: m.status,
      debit: isCredit ? amt : 0, credit: isCredit ? 0 : amt, balance,
    };
  });

  entries.push(...datedOpenings);
  entries.sort((a, b) => a.txnDate.localeCompare(b.txnDate) || a.id - b.id);
  for (const entry of entries) {
    balance = round2(balance + entry.debit - entry.credit);
    entry.balance = balance;
  }

  return {
    accountId: acc.id, code: acc.code, name: acc.name, type: acc.type,
    from: from ?? null, to: to ?? null,
    openingBalance: opening, closingBalance: balance, entries,
  };
}

// ─── Receivables aging ───────────────────────────────────────────────────────

export interface AgingBuckets {
  current: number;   // not yet due (due date on/after asOf)
  d1_30: number;
  d31_60: number;
  d61_90: number;
  d90_plus: number;
  total: number;
}

export interface AgingRow extends AgingBuckets {
  tenantId: number;
  tenantName: string | null;
}

export interface AgingReport {
  asOf: string;
  rows: AgingRow[];
  totals: AgingBuckets;
}

const emptyBuckets = (): AgingBuckets => ({ current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0, total: 0 });

/**
 * Receivables aging as of a date. Each tenant's outstanding rent charges
 * (amount − allocated, non-cancelled) are bucketed by how overdue they are
 * relative to `asOf` (dueDate): not-yet-due → current, else 1–30 / 31–60 /
 * 61–90 / 90+ days past due. Sourced from rent_charges (the accrual subsystem),
 * which the ledger receivable account mirrors.
 */
export async function agingReport(exec: Exec = db, asOf?: string): Promise<AgingReport> {
  const on = new Date().toISOString().slice(0, 10);
  if (asOf && asOf !== on) {
    throw Object.assign(new Error("لا يتوفر سجل كامل لتخصيص الدفعات في التاريخ المطلوب. اعرض أعمار الذمم الحالية، أو راجع صافي حساب الذمم في ميزان المراجعة بتاريخ التقرير."), { status: 422, expose: true });
  }
  const age = sql<number>`(${on}::date - ${rentChargesTable.dueDate}::date)`;
  const outstanding = sql`(${rentChargesTable.amountILS} - ${rentChargesTable.allocatedILS})`;
  const bucket = (lo: number | null, hi: number | null) => {
    const conds = [sql`${age} >= ${lo ?? -999999}`];
    if (hi != null) conds.push(sql`${age} <= ${hi}`);
    return sql<string>`coalesce(sum(${outstanding}) filter (where ${sql.join(conds, sql` and `)}), 0)`;
  };
  const rows = await exec
    .select({
      tenantId: rentChargesTable.tenantId,
      tenantName: tenantsTable.name,
      current: sql<string>`coalesce(sum(${outstanding}) filter (where ${age} <= 0), 0)`,
      d1_30: bucket(1, 30),
      d31_60: bucket(31, 60),
      d61_90: bucket(61, 90),
      d90_plus: bucket(91, null),
      total: sql<string>`coalesce(sum(${outstanding}), 0)`,
    })
    .from(rentChargesTable)
    .leftJoin(tenantsTable, eq(tenantsTable.id, rentChargesTable.tenantId))
    .where(and(ne(rentChargesTable.status, "cancelled"), sql`${outstanding} > 0.005`))
    .groupBy(rentChargesTable.tenantId, tenantsTable.name);

  const totals = emptyBuckets();
  const out: AgingRow[] = rows.map((r) => {
    const row: AgingRow = {
      tenantId: r.tenantId, tenantName: r.tenantName ?? null,
      current: round2(Number(r.current)), d1_30: round2(Number(r.d1_30)),
      d31_60: round2(Number(r.d31_60)), d61_90: round2(Number(r.d61_90)),
      d90_plus: round2(Number(r.d90_plus)), total: round2(Number(r.total)),
    };
    totals.current = round2(totals.current + row.current);
    totals.d1_30 = round2(totals.d1_30 + row.d1_30);
    totals.d31_60 = round2(totals.d31_60 + row.d31_60);
    totals.d61_90 = round2(totals.d61_90 + row.d61_90);
    totals.d90_plus = round2(totals.d90_plus + row.d90_plus);
    totals.total = round2(totals.total + row.total);
    return row;
  });
  out.sort((a, b) => b.total - a.total); // largest debtors first
  return { asOf: on, rows: out, totals };
}

// ─── Audit trail (movement log + corrections) ────────────────────────────────

export interface AuditMovement {
  id: number;
  txnDate: string;
  periodId: number | null;
  accountId: number;
  accountName: string | null;
  code: string | null;
  sourceType: string;
  sourceId: number | null;
  entryId: string | null;
  direction: string;
  amountILS: number;
  status: string;
  reversesId: number | null;
  reason: string | null;
  createdBy: number | null;
  createdByName: string | null;
  createdAt: string;
}

/**
 * Audit trail of ledger movements, newest first. Every posted/reversed row with
 * its account, source document, who created it and why. Filterable by date range,
 * account and source type; capped by `limit` (default 200, max 1000).
 */
export async function auditMovements(
  exec: Exec = db,
  opts: { from?: string; to?: string; accountId?: number; sourceType?: string; limit?: number } = {},
): Promise<AuditMovement[]> {
  const conds = [] as any[];
  if (opts.from) conds.push(gte(financialMovementsTable.txnDate, opts.from));
  if (opts.to) conds.push(lte(financialMovementsTable.txnDate, opts.to));
  if (opts.accountId) conds.push(eq(financialMovementsTable.accountId, opts.accountId));
  if (opts.sourceType) conds.push(eq(financialMovementsTable.sourceType, opts.sourceType));
  const limit = Math.min(Math.max(1, opts.limit ?? 200), 1000);
  const rows = await exec
    .select({
      id: financialMovementsTable.id,
      txnDate: financialMovementsTable.txnDate,
      periodId: financialMovementsTable.periodId,
      accountId: financialMovementsTable.accountId,
      accountName: accountsTable.name,
      code: accountsTable.code,
      sourceType: financialMovementsTable.sourceType,
      sourceId: financialMovementsTable.sourceId,
      entryId: financialMovementsTable.entryId,
      direction: financialMovementsTable.direction,
      amountILS: financialMovementsTable.amountILS,
      status: financialMovementsTable.status,
      reversesId: financialMovementsTable.reversesId,
      reason: financialMovementsTable.reason,
      createdBy: financialMovementsTable.createdBy,
      createdByName: usersTable.name,
      createdAt: financialMovementsTable.createdAt,
    })
    .from(financialMovementsTable)
    .leftJoin(accountsTable, eq(accountsTable.id, financialMovementsTable.accountId))
    .leftJoin(usersTable, eq(usersTable.id, financialMovementsTable.createdBy))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(financialMovementsTable.id))
    .limit(limit);
  return rows.map((r) => ({
    ...r, amountILS: Number(r.amountILS),
    accountName: r.accountName ?? null, code: r.code ?? null,
    createdByName: r.createdByName ?? null,
    createdAt: new Date(r.createdAt as any).toISOString(),
  }));
}

export interface Correction {
  reversalId: number;
  originalId: number;
  accountId: number;
  accountName: string | null;
  amountILS: number;
  direction: string;
  txnDate: string;
  reason: string | null;
  createdByName: string | null;
  createdAt: string;
}

/** Corrections log: every reversal movement with the original it offsets. */
export async function corrections(exec: Exec = db, limit = 200): Promise<Correction[]> {
  const capped = Math.min(Math.max(1, limit), 1000);
  const rows = await exec
    .select({
      reversalId: financialMovementsTable.id,
      originalId: financialMovementsTable.reversesId,
      accountId: financialMovementsTable.accountId,
      accountName: accountsTable.name,
      amountILS: financialMovementsTable.amountILS,
      direction: financialMovementsTable.direction,
      txnDate: financialMovementsTable.txnDate,
      reason: financialMovementsTable.reason,
      createdByName: usersTable.name,
      createdAt: financialMovementsTable.createdAt,
    })
    .from(financialMovementsTable)
    .leftJoin(accountsTable, eq(accountsTable.id, financialMovementsTable.accountId))
    .leftJoin(usersTable, eq(usersTable.id, financialMovementsTable.createdBy))
    .where(sql`${financialMovementsTable.reversesId} is not null`)
    .orderBy(desc(financialMovementsTable.id))
    .limit(capped);
  return rows.map((r) => ({
    ...r, originalId: r.originalId as number, amountILS: Number(r.amountILS),
    accountName: r.accountName ?? null, createdByName: r.createdByName ?? null,
    createdAt: new Date(r.createdAt as any).toISOString(),
  }));
}
