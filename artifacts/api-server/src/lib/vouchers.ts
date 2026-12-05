import { db, receiptVouchersTable, paymentVouchersTable, contractsTable } from "@workspace/db";
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * Concurrency-safe voucher number generation using:
 *   1. pg_advisory_xact_lock — ensures only one DB session at a time can execute
 *      the MAX() + INSERT for a given voucher type.  The lock is held for the
 *      duration of the caller's transaction and released automatically on
 *      commit or rollback.
 *   2. The caller MUST run this inside db.transaction() so that the lock scope
 *      extends to cover the INSERT, leaving no window for duplicate numbers.
 *
 * Lock IDs (bigint):  unique constants per voucher type, guaranteed not to
 * collide with each other.
 */

// Stable advisory lock IDs for each sequence
const LOCK_RV = 1_101_001;
const LOCK_PV = 1_101_002;
const LOCK_CTR = 1_101_003;

// The transaction client type — the callback arg of db.transaction()
type TxClient = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Next `<PREFIX>-<YEAR>-NNNNNN` for a numbered document.
 *
 * The sequence is taken as a NUMBER, from the rows that match this exact
 * prefix and year, and nothing else — because taking `max()` over the whole
 * text column got all three of those wrong:
 *
 *   · Text order, not numeric. Harmless only while every number is zero-padded
 *     to the same width, which nothing enforced.
 *   · Any number that is not of this shape could win the max and then parse to
 *     NaN, which silently restarted the sequence at 000001 and made the next
 *     save fail on the unique index — a legitimate-looking "رقم السند موجود
 *     مسبقاً" that no amount of staring at the vouchers list would explain.
 *     One row named `SMOKE-R2` was enough: 'S' outsorts 'R'.
 *   · All years at once, so the year embedded in the number was decoration —
 *     the first voucher of a new year continued the previous year's count.
 *
 * Non-matching rows are now ignored rather than able to break numbering, and a
 * manually entered number of the right shape is respected (the next one comes
 * after it). The unique index stays the backstop; the advisory lock is what
 * makes read-then-insert safe for concurrent callers.
 */
async function nextSequenceWithLock(
  tx: TxClient,
  table: typeof receiptVouchersTable | typeof paymentVouchersTable | typeof contractsTable,
  column: AnyPgColumn,
  prefix: string,
  year: number,
  lockId: number,
): Promise<string> {
  // Acquire an exclusive advisory lock for this voucher type.
  // pg_advisory_xact_lock blocks until it can acquire and is released
  // automatically when the surrounding transaction ends.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockId})`);

  const pattern = `^${prefix}-${year}-([0-9]+)$`;
  const [row] = await tx
    .select({
      maxSeq: sql<number | null>`max((regexp_match(${column}, ${pattern}))[1]::bigint)`,
    })
    .from(table as typeof receiptVouchersTable);

  const seq = (Number(row?.maxSeq ?? 0) + 1).toString().padStart(6, "0");
  return `${prefix}-${year}-${seq}`;
}

export async function generateReceiptVoucherNumber(tx: TxClient): Promise<string> {
  return nextSequenceWithLock(tx, receiptVouchersTable, receiptVouchersTable.voucherNumber, "RV", new Date().getFullYear(), LOCK_RV);
}

export async function generatePaymentVoucherNumber(tx: TxClient): Promise<string> {
  return nextSequenceWithLock(tx, paymentVouchersTable, paymentVouchersTable.voucherNumber, "PV", new Date().getFullYear(), LOCK_PV);
}

export async function generateContractNumber(tx: TxClient): Promise<string> {
  return nextSequenceWithLock(tx, contractsTable, contractsTable.contractNumber, "CTR", new Date().getFullYear(), LOCK_CTR);
}
