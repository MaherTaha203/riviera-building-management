// Read-only migration journal guard. Production must never bootstrap a database
// implicitly. A missing or inaccessible history is a hard failure there.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "@workspace/db";

interface JournalEntry { idx: number; tag: string; when: number }
interface Journal { entries: JournalEntry[] }
const PREFLIGHT = process.argv.includes("--preflight");
const PRODUCTION = process.argv.includes("--production");
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../lib/db/migrations");

function fail(message: string): never { throw new Error(message); }

function expectedJournal() {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8")) as Journal;
  const entries = [...journal.entries].sort((a, b) => a.idx - b.idx);
  if (!entries.length || entries.some((e, i) => e.idx !== i || !Number.isSafeInteger(e.when) || (i > 0 && e.when <= entries[i - 1]!.when))) {
    fail("Invalid repository migration journal ordering");
  }
  return entries.map(e => ({
    ...e,
    hash: createHash("sha256").update(readFileSync(join(MIGRATIONS_DIR, e.tag + ".sql"))).digest("hex"),
  }));
}

async function main(): Promise<void> {
  const expected = expectedJournal();
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const identity = await client.query<{ role: string; db: string; can_create: boolean }>(
      "select current_user as role, current_database() as db, has_schema_privilege(current_user, 'public', 'CREATE') as can_create",
    );
    const who = identity.rows[0];
    if (!who) fail("Cannot verify database identity");
    if (PRODUCTION) {
      const host = process.env.PRODUCTION_EXPECTED_HOST?.trim().toLowerCase();
      if (!host) fail("PRODUCTION_EXPECTED_HOST is required; configure the independently verified direct production hostname");
      const target = new URL(process.env.DATABASE_URL ?? "");
      if (target.hostname.toLowerCase() !== host || target.hostname.includes("-pooler")) {
        fail("Production connection hostname mismatch or pooled endpoint; refusing migration");
      }
      if (who.role !== "neondb_owner" || who.db !== "neondb" || !who.can_create) {
        fail("Production requires database neondb, role neondb_owner and CREATE on public");
      }
    }
    // pg_catalog exposes relation metadata independently of table grants.
    const catalog = await client.query<{ history: boolean; tables: number }>(
      `select exists (select 1 from pg_catalog.pg_class c
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'drizzle' and c.relname = '__drizzle_migrations'
        and c.relkind in ('r','p')) as history,
        (select count(*)::int from pg_catalog.pg_class c
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r','p')) as tables`,
    );
    const state = catalog.rows[0];
    if (!state) fail("Cannot inspect database catalog");
    if (!state.history) {
      if (PREFLIGHT && !PRODUCTION && state.tables === 0 && who.can_create) {
        console.log("✓ preflight: empty non-production database");
        return;
      }
      fail("Migration history missing; refusing to migrate (production bootstrap is forbidden)");
    }
    const privileges = await client.query<{ usable: boolean; readable: boolean; writable: boolean }>(
      `select has_schema_privilege(current_user, n.oid, 'USAGE') as usable,
        has_table_privilege(current_user, c.oid, 'SELECT') as readable,
        has_table_privilege(current_user, c.oid, 'INSERT') as writable
        from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'drizzle' and c.relname = '__drizzle_migrations'`,
    );
    const access = privileges.rows[0];
    if (!access?.usable || !access.readable || (PREFLIGHT && (!access.writable || !who.can_create))) {
      fail("Insufficient migration permissions; verify database role");
    }
    const applied = await client.query<{ hash: string; created_at: string | number }>(
      "select hash, created_at from drizzle.__drizzle_migrations order by created_at asc, id asc",
    );
    if (PRODUCTION && (applied.rows.length === 0 || state.tables === 0)) {
      fail("Production migration history or application tables are empty");
    }
    if (applied.rows.length > expected.length || applied.rows.some((row, i) => row.hash !== expected[i]?.hash || Number(row.created_at) !== expected[i]?.when)) {
      fail("Migration history is not an exact ordered prefix of the repository journal (hash/timestamp mismatch, duplicate, gap or unknown migration)");
    }
    const pending = expected.slice(applied.rows.length);
    if (pending.length && !PREFLIGHT) fail("Pending migrations: " + pending.map(e => e.tag).join(", "));
    if (pending.length) console.log("✓ preflight: " + pending.length + " pending migration(s): " + pending.map(e => e.tag).join(", "));
    else console.log("✓ schema in sync — " + expected.length + " migration(s) applied, journal matches.");
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); }
  }
}

main().catch((e: unknown) => {
  // Never print a connection URL or raw driver error with sensitive details.
  const message = e instanceof Error ? e.message : "Unknown error";
  console.error("✗ schema check FAILED:", message.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted]"));
  process.exitCode = 1;
}).finally(async () => { await pool.end().catch(() => {}); });
