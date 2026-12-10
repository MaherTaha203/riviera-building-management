// ---------------------------------------------------------------------------
// Accounts bridge (Phase 1, slice 4) — keep the unified `accounts` table in
// sync with the legacy bank_accounts, and resolve the ledger account a voucher
// movement should hit. Transitional: once the legacy table is retired, the
// mirror + legacy lookups go away and callers use accounts directly.
// ---------------------------------------------------------------------------
import { db, accountsTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { accountBalanceILS, accountPostedMovementCount } from "./ledger";

type Exec = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

interface LegacyBank {
  id: number;
  bankName: string;
  accountName: string;
  currency: string;
  balanceILS?: string | number | null;
}

/**
 * Ensure an `accounts` mirror exists for a legacy bank account. Idempotent:
 * returns the existing mirror if one is already linked. New mirrors open at the
 * bank's current balance (a documented opening), so a freshly created bank
 * account (balance 0) opens at 0.
 */
export async function mirrorBankAccount(tx: Exec, bank: LegacyBank) {
  const [existing] = await tx.select().from(accountsTable).where(eq(accountsTable.legacyBankAccountId, bank.id));
  if (existing) return existing;
  const [created] = await tx
    .insert(accountsTable)
    .values({
      kind: "bank",
      name: `${bank.bankName} — ${bank.accountName}`,
      currency: bank.currency,
      openingBalanceILS: bank.balanceILS != null ? String(bank.balanceILS) : "0",
      openingDate: new Date().toISOString().slice(0, 10),
      openingSource: "created with bank account",
      legacyBankAccountId: bank.id,
    })
    .returning();
  return created;
}

/** Resolve the unified account id for a legacy bank_account id (or null). */
export async function resolveBankAccountId(tx: Exec, legacyBankAccountId: number): Promise<number | null> {
  const [a] = await tx.select({ id: accountsTable.id }).from(accountsTable).where(eq(accountsTable.legacyBankAccountId, legacyBankAccountId));
  return a?.id ?? null;
}

/** Resolve the main cash account id (lowest-id active cash account, or null). */
export async function resolveCashAccountId(tx: Exec): Promise<number | null> {
  const [a] = await tx
    .select({ id: accountsTable.id })
    .from(accountsTable)
    .where(and(eq(accountsTable.kind, "cash"), eq(accountsTable.isActive, true)))
    .orderBy(accountsTable.id);
  return a?.id ?? null;
}

/**
 * Fixed codes for the seeded system chart of accounts (Phase 2, slice 1). These
 * are the contra accounts double-entry postings hit. Kept in sync with the
 * SYSTEM_ACCOUNTS seed in scripts/src/provision-accounts.ts.
 */
export const SYSTEM_ACCOUNTS = {
  CASH: "1000",
  RECEIVABLE: "1100",
  PAYABLE: "2000",
  OWNER_EQUITY: "3000",
  RETAINED_EARNINGS: "3100",
  OPENING_EQUITY: "3900",
  RENT_INCOME: "4000",
  LATE_FEE_INCOME: "4100",
  EXPENSES: "5000",
  OTHER_EXPENSES: "5900",
  FX_GAIN: "4200",
  FX_LOSS: "5200",
} as const;

/** Resolve a system account id by its fixed code (or null if not provisioned). */
export async function resolveSystemAccountId(tx: Exec, code: string): Promise<number | null> {
  const [a] = await tx.select({ id: accountsTable.id }).from(accountsTable).where(eq(accountsTable.code, code));
  return a?.id ?? null;
}

/**
 * Resolve a system account id by code, throwing a clear error if it is missing.
 * Double-entry postings depend on these contra accounts existing (run
 * provision:accounts), so a missing one is a provisioning fault, not a user error.
 */
export async function requireSystemAccountId(tx: Exec, code: string): Promise<number> {
  const id = await resolveSystemAccountId(tx, code);
  if (id == null) throw new Error(`system account ${code} not provisioned — run provision:accounts`);
  return id;
}

/**
 * Authoritative cash balance (read-cutover, Phase 1): the ledger projection of
 * the main cash account once it has any posted movement, else `legacyBalance`
 * (the caller's pre-ledger figure, e.g. Σ cash receipts − Σ cash payments) as a
 * self-guarding fallback so a balance is never wrongly shown as zero before the
 * ledger is populated. Single source shared by every reader of the cash
 * balance (cash-fund page, dashboard KPI, …) so they can never drift apart —
 * that drift (one reader on the ledger projection, another still on a legacy
 * sum that ignores transfers) is exactly how this figure broke before.
 */
export async function cashBalanceILS(exec: Exec, legacyBalance: number): Promise<number> {
  const cashAccId = await resolveCashAccountId(exec);
  if (cashAccId != null && (await accountPostedMovementCount(exec, cashAccId)) > 0) {
    return accountBalanceILS(exec, cashAccId);
  }
  return legacyBalance;
}

/** A legacy bank_accounts row, as far as resolveBankBalances needs it. */
export interface LegacyBankBalance {
  id: number;
  balanceILS: string | number;
}

/**
 * Authoritative balance of every given bank account (read-cutover, Phase 1),
 * keyed by its legacy bank_accounts id: the ledger projection of its mirror
 * once that mirror has posted movements, else its legacy stored balance_ils.
 * Single source shared by every reader of bank balances (bank-accounts page,
 * dashboard KPI, …): a reader that instead summed `balance_ils` directly would
 * miss every account-to-account transfer, which only ever posts to the ledger
 * mirror — exactly the drift that used to make the dashboard's bank total
 * disagree with the Bank Accounts page after any transfer.
 */
export async function resolveBankBalances(exec: Exec, banks: LegacyBankBalance[]): Promise<Map<number, number>> {
  const mirrors = await exec.select({ id: accountsTable.id, legacyId: accountsTable.legacyBankAccountId }).from(accountsTable);
  const mirrorByLegacy = new Map(mirrors.filter((m) => m.legacyId != null).map((m) => [m.legacyId as number, m.id]));
  const out = new Map<number, number>();
  for (const b of banks) {
    const mirrorId = mirrorByLegacy.get(b.id);
    const balance = mirrorId != null && (await accountPostedMovementCount(exec, mirrorId)) > 0
      ? await accountBalanceILS(exec, mirrorId)
      : Number(b.balanceILS);
    out.set(b.id, balance);
  }
  return out;
}
