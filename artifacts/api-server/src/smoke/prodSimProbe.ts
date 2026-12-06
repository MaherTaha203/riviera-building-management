// ---------------------------------------------------------------------------
// End-to-end endpoint probe — a regression gate for the dashboard outage.
//
// Boots the real Express app against whatever DATABASE_URL points at, logs in,
// and asserts the HTTP status of every endpoint the dashboard and the financial
// pages call, plus the four write paths that record money.
//
// Why this exists: the production dashboard went down because the application
// expected migration 0009's cheques.receipt_voucher_id / payment_voucher_id
// columns against a database that never received them. Seven GET endpoints and
// every probed write path returned 500 — yet every unit and smoke suite passed,
// because they all ran against a correctly migrated database. Only something
// that actually speaks HTTP to the assembled app catches a whole class of
// outage where the code and the schema disagree.
//
// Verdict rules: a GET must return 2xx. A write is a failure on 5xx — an
// unhandled server fault, which is how a schema/code mismatch surfaces — while
// a 4xx is reported but not fatal, since that is validation or fixture data
// talking, not the server falling over.
//
// Expect two reported-but-not-fatal 4xx writes when this runs after the smoke
// suites in CI, both of them the server behaving correctly on the state those
// suites leave behind:
//   · POST /receipt-vouchers → 409 duplicate voucher number. generateReceipt-
//     VoucherNumber() takes max() over a TEXT column, so the smoke fixtures'
//     'SMOKE-R2' outsorts 'RV-2026-…'; parseInt('R2') is NaN and the sequence
//     restarts at 1. Latent in production (every number there conforms today)
//     and reported separately — the unique constraint makes it fail closed.
//   · POST /rent-charges/generate → 409 closed financial period, because the
//     closing smoke closes a period the generated range spans.
//
//   DATABASE_URL=… tsx src/smoke/prodSimProbe.ts
//
// Exit codes: 0 = every probe acceptable, 1 = at least one failure.
// ---------------------------------------------------------------------------
import { db, pool, usersTable, tenantsTable, unitsTable, contractsTable, receiptVouchersTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import app from "../app";
import { hashPassword } from "../lib/hash";

const PORT = Number(process.env.PROBE_PORT ?? 8099);
const BASE = `http://127.0.0.1:${PORT}/api`;

function readProbes(tenantId: number): Array<[string, string]> {
  return [
    ["GET", "/dashboard/summary"],
    ["GET", "/dashboard/recent-activity"],
    ["GET", "/dashboard/latest-receipts"],
    ["GET", "/dashboard/notices"],
    ["GET", "/receipt-vouchers"],
    ["GET", "/payment-vouchers"],
    ["GET", "/cheques"],
    ["GET", "/cheques/legacy-unlinked"],
    ["GET", `/account-statements?tenantId=${tenantId}`],
    ["GET", "/tenants"],
    ["GET", "/contracts"],
    ["GET", "/units"],
    ["GET", "/bank-accounts"],
    ["GET", "/transfers"],
    ["GET", "/rent-charges"],
    ["GET", "/reports/trial-balance"],
    ["GET", "/reports/income-statement"],
    // The balance sheet and the aging report are the two financial statements
    // the receivable reclassification changed; probing them over HTTP is what
    // catches the assembled app disagreeing with the database, which no
    // function-level suite can.
    ["GET", "/reports/balance-sheet"],
    ["GET", "/reports/aging"],
    ["GET", "/ledger/accounts"],
  ];
}

/**
 * Write probes: can the business still record money at all?
 *
 * Built from fixtures resolved out of the live database rather than hardcoded
 * ids, so the probe reports on the server's health and not on whether some
 * earlier suite happened to leave a row at id 1.
 */
function writeProbes(fx: { tenantId: number; contractId: number; today: string }): Array<[string, string, unknown]> {
  const stamp = Date.now();
  return [
    ["POST", "/receipt-vouchers", {
      voucherNumber: `PW-CASH-${stamp}`, date: fx.today, payerName: "اختبار", tenantId: fx.tenantId,
      amount: 100, amountILS: 100, currency: "ILS", exchangeRate: 1, paymentMethod: "cash",
    }],
    ["POST", "/receipt-vouchers", {
      voucherNumber: `PW-CHQ-${stamp}`, date: fx.today, payerName: "اختبار", tenantId: fx.tenantId,
      amount: 100, amountILS: 100, currency: "ILS", exchangeRate: 1, paymentMethod: "cheque",
      chequeNumber: `PW-${stamp}`, bankName: "بنك", chequeDate: fx.today, dueDate: fx.today,
    }],
    ["POST", "/payment-vouchers", {
      voucherNumber: `PW-PAY-${stamp}`, date: fx.today, beneficiaryName: "اختبار",
      amount: 50, amountILS: 50, currency: "ILS", exchangeRate: 1, paymentMethod: "cash", category: "maintenance",
    }],
    ["POST", "/rent-charges/generate", { contractId: fx.contractId, upToDate: fx.today }],
  ];
}

interface Fixtures {
  tenantId: number;
  contractId: number;
  today: string;
}

/**
 * Ensures the probe has an admin login and at least one tenant/unit/contract to
 * write against, then reports the ids it will actually use. Existing rows are
 * reused — the probe must never assume a particular id exists.
 */
async function seed(): Promise<Fixtures> {
  const hash = await hashPassword("probe-pass");
  // Explicit id: the smoke scripts insert fixed ids without advancing the
  // sequence, so a bare insert can collide on the primary key.
  await db.execute(sql`insert into users (id, username, password_hash, name, role)
    values ((select coalesce(max(id), 0) + 1 from users), 'probe', ${hash}, 'Probe', 'admin')
    on conflict (username) do update set password_hash = ${hash}`);

  const today = new Date().toISOString().split("T")[0];
  let [contract] = await db.select().from(contractsTable).where(eq(contractsTable.status, "active")).limit(1);

  if (!contract) {
    const [tenant] = await db.insert(tenantsTable).values({ name: "مستأجر تشخيصي", phone: "0" }).returning();
    const [unit] = await db
      .insert(unitsTable)
      .values({ unitNumber: `P-${Date.now()}`, type: "apartment", area: "80", floor: "1", status: "occupied" } as typeof unitsTable.$inferInsert)
      .returning();
    [contract] = await db
      .insert(contractsTable)
      .values({
        contractNumber: `P-C-${Date.now()}`, tenantId: tenant.id, unitId: unit.id,
        startDate: `${today.slice(0, 4)}-01-01`, endDate: `${today.slice(0, 4)}-12-31`,
        rentAmount: "500", currency: "ILS", exchangeRate: "1", rentAmountILS: "500",
        paymentFrequency: "monthly", status: "active",
      })
      .returning();
    await db.insert(receiptVouchersTable).values({
      voucherNumber: `P-R-${Date.now()}`, date: today, payerName: "م", tenantId: tenant.id,
      amount: "100", currency: "ILS", exchangeRate: "1", amountILS: "100", paymentMethod: "cash",
    });
  }

  return { tenantId: contract.tenantId, contractId: contract.id, today };
}

async function main(): Promise<void> {
  const fx = await seed();
  const server = app.listen(PORT);
  await new Promise((r) => server.once("listening", r));

  const login = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "probe", password: "probe-pass" }),
  });
  if (!login.ok) {
    console.log(`login failed: HTTP ${login.status} ${await login.text()}`);
    server.close();
    await pool.end();
    process.exit(1);
  }
  const { token } = (await login.json()) as { token: string };
  console.log(`login: HTTP ${login.status} (token acquired)\n`);

  let failures = 0;
  for (const [method, path] of readProbes(fx.tenantId)) {
    const res = await fetch(`${BASE}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
    const body = await res.text();
    const ok = res.status >= 200 && res.status < 300;
    if (!ok) failures++;
    const detail = ok ? `${body.slice(0, 60)}${body.length > 60 ? "…" : ""}` : body.slice(0, 160);
    console.log(`  ${ok ? "✓" : "✗"} ${method} ${path} → HTTP ${res.status}  ${detail}`);
  }

  console.log("\n  — voucher validation regression —");
  const [otherTenant] = await db.select({ id: tenantsTable.id }).from(tenantsTable).where(sql`id <> ${fx.tenantId}`).limit(1);
  const invalidCases = [
    ["/receipt-vouchers", { date: fx.today, payerName: "اختبار", tenantId: fx.tenantId, amount: 100, amountILS: 200, currency: "ILS", exchangeRate: 1, paymentMethod: "cash" }],
    ["/payment-vouchers", { date: fx.today, beneficiaryName: "اختبار", amount: -50, amountILS: -50, currency: "ILS", exchangeRate: 1, paymentMethod: "cash", category: "maintenance" }],
    ["/receipt-vouchers", { date: fx.today, payerName: "اختبار", tenantId: otherTenant?.id ?? fx.tenantId + 1000000, contractId: fx.contractId, amount: 100, amountILS: 100, currency: "ILS", exchangeRate: 1, paymentMethod: "cash" }],
  ] as const;
  for (const [path, body] of invalidCases) {
    const res = await fetch(BASE + path, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (res.status !== 400) failures++;
    console.log("  " + (res.status === 400 ? "✓" : "✗") + " invalid voucher " + path + " → HTTP " + res.status);
  }
  console.log("\n  — write paths —");
  for (const [method, path, body] of writeProbes(fx)) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const ok = res.status >= 200 && res.status < 300;
    // A 5xx is the server falling over — that is what a code/schema mismatch
    // looks like, and it fails the gate. A 4xx is the server correctly
    // rejecting this payload or fixture: reported, but not an outage.
    const fatal = res.status >= 500;
    if (fatal) failures++;
    const label = path === "/receipt-vouchers" ? `${path} (${(body as { paymentMethod: string }).paymentMethod})` : path;
    console.log(`  ${ok ? "✓" : fatal ? "✗" : "~"} ${method} ${label} → HTTP ${res.status}  ${text.slice(0, ok ? 60 : 150)}`);
  }

  console.log(`\n${failures === 0 ? "✓ all probes acceptable" : `✗ ${failures} probe(s) failing`}`);
  server.close();
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error("probe crashed:", e);
  try { await pool.end(); } catch { /* ignore */ }
  process.exit(1);
});
