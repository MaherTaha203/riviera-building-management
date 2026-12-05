// ---------------------------------------------------------------------------
// Schema-version guard.
//
// Compares the migration journal in the repository against the migrations the
// target database has actually recorded in drizzle.__drizzle_migrations, and
// exits non-zero if the code would be running ahead of (or behind) its schema.
//
// Why this exists: the production dashboard went down because the application
// shipped at a commit that expected migration 0009's cheques.receipt_voucher_id
// / payment_voucher_id columns, while the production database had never been
// migrated at all — it had no tracking table, so nothing anywhere noticed that
// the schema was eight migrations behind the code. Every endpoint that touched
// the cheques table returned 500, which meant the business could not record a
// receipt, an expense, or a rent charge. A single query would have caught it.
//
// Hashing matches drizzle-orm's own migrator exactly — sha256 of the raw .sql
// file contents, hex — so the hashes computed here are directly comparable to
// the ones `drizzle-kit migrate` writes.
//
//   DATABASE_URL=… pnpm --filter @workspace/scripts run check:schema
//
// Exit codes: 0 = in sync, 1 = out of sync (or the database is unreachable).
// ---------------------------------------------------------------------------
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "@workspace/db";

interface JournalEntry {
  idx: number;
  tag: string;
}

interface Journal {
  entries: JournalEntry[];
}

/** Repo-relative path to the drizzle migrations folder. */
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../lib/db/migrations");

/** Identical to drizzle-orm's migrator: sha256 of the file's raw contents. */
function migrationHash(tag: string): string {
  const sql = readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`)).toString();
  return createHash("sha256").update(sql).digest("hex");
}

function readJournal(): JournalEntry[] {
  const raw = readFileSync(join(MIGRATIONS_DIR, "meta", "_journal.json")).toString();
  const journal = JSON.parse(raw) as Journal;
  return [...journal.entries].sort((a, b) => a.idx - b.idx);
}

/**
 * Hashes recorded in the target database. A missing drizzle schema or tracking
 * table is not an error to swallow: it means no migration has ever been applied
 * there, which is exactly the production state that caused the outage.
 */
async function appliedHashes(): Promise<string[] | null> {
  const { rows } = await pool.query<{ exists: boolean }>(
    `select exists (
       select 1 from information_schema.tables
       where table_schema = 'drizzle' and table_name = '__drizzle_migrations'
     ) as exists`,
  );
  if (!rows[0]?.exists) return null;
  const applied = await pool.query<{ hash: string }>(
    `select hash from drizzle.__drizzle_migrations order by created_at asc`,
  );
  return applied.rows.map(r => r.hash);
}

async function main(): Promise<void> {
  const entries = readJournal();
  const expected = entries.map(e => ({ tag: e.tag, hash: migrationHash(e.tag) }));

  const applied = await appliedHashes();
  if (applied === null) {
    console.error("✗ schema check FAILED: drizzle.__drizzle_migrations does not exist.");
    console.error("  The target database has no migration tracking, so no migration has");
    console.error("  ever been applied to it by drizzle-kit. Expected these migrations:");
    for (const e of expected) console.error(`    - ${e.tag}`);
    console.error("\n  Note: migration 0000 contains plain CREATE TABLE statements, so on a");
    console.error("  database that already has tables it must be baselined (record the");
    console.error("  hashes) rather than replayed.");
    process.exitCode = 1;
    return;
  }

  const appliedSet = new Set(applied);
  const missing = expected.filter(e => !appliedSet.has(e.hash));
  const expectedSet = new Set(expected.map(e => e.hash));
  const unknown = applied.filter(h => !expectedSet.has(h));

  if (missing.length === 0 && unknown.length === 0) {
    console.log(`✓ schema in sync — ${expected.length} migration(s) applied, journal matches.`);
    return;
  }

  console.error("✗ schema check FAILED: the database does not match the migration journal.");
  if (missing.length > 0) {
    console.error(`\n  ${missing.length} migration(s) in the repository are NOT applied:`);
    for (const e of missing) console.error(`    - ${e.tag}  (${e.hash.slice(0, 12)}…)`);
    console.error("\n  Code built from this commit may query columns that do not exist yet.");
    console.error("  Apply the migrations before deploying this commit.");
  }
  if (unknown.length > 0) {
    console.error(`\n  ${unknown.length} migration(s) applied to the database are NOT in the journal:`);
    for (const h of unknown) console.error(`    - ${h.slice(0, 12)}…`);
    console.error("\n  The database is ahead of this commit, or a migration file was edited");
    console.error("  after being applied (editing an applied .sql changes its hash).");
  }
  process.exitCode = 1;
}

main()
  .catch((e: unknown) => {
    console.error("✗ schema check could not run:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => { /* already closed */ });
  });
