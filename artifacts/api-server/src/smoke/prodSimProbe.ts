// ---------------------------------------------------------------------------
// Diagnostic probe (incident investigation, not a CI gate).
//
// Boots the real Express app against whatever DATABASE_URL points at, logs in,
// and reports the HTTP status of every endpoint the dashboard and the financial
// pages call. Run it twice — once against a schema WITHOUT migration 0009 (the
// production-equivalent schema) and once against a fully migrated schema — to
// show exactly which endpoints the missing migration takes down.
//
//   DATABASE_URL=… tsx src/smoke/prodSimProbe.ts
// ---------------------------------------------------------------------------
import { db, pool, usersTable, tenantsTable, unitsTable, contractsTable, receiptVouchersTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import app from "../app";
import { hashPassword } from "../lib/hash";

const PORT = Number(process.env.PROBE_PORT ?? 8099);
const BASE = `http://127.0.0.1:${PORT}/api`;

const ENDPOINTS: Array<[string, string]> = [
  ["GET", "/dashboard/summary"],
  ["GET", "/dashboard/recent-activity"],
  ["GET", "/dashboard/latest-receipts"],
  ["GET", "/dashboard/notices"],
  ["GET", "/receipt-vouchers"],
  ["GET", "/payment-vouchers"],
  ["GET", "/cheques"],
  ["GET", "/cheques/legacy-unlinked"],
  ["GET", "/account-statements?tenantId=1"],
  ["GET", "/tenants"],
  ["GET", "/contracts"],
  ["GET", "/units"],
  ["GET", "/bank-accounts"],
  ["GET", "/transfers"],
  ["GET", "/rent-charges"],
  ["GET", "/reports/trial-balance"],
  ["GET", "/ledger/accounts"],
];

/** Write probes: can the business still record money at all? */
const WRITES: Array<[string, string, unknown]> = [
  ["POST", "/receipt-vouchers", {
    voucherNumber: `PW-CASH-${Date.now()}`, date: "2026-12-01", payerName: "اختبار", tenantId: 1,
    amount: 100, amountILS: 100, currency: "ILS", exchangeRate: 1, paymentMethod: "cash",
  }],
  ["POST", "/receipt-vouchers", {
    voucherNumber: `PW-CHQ-${Date.now()}`, date: "2026-12-01", payerName: "اختبار", tenantId: 1,
    amount: 100, amountILS: 100, currency: "ILS", exchangeRate: 1, paymentMethod: "cheque",
    chequeNumber: `PW-${Date.now()}`, bankName: "بنك", chequeDate: "2026-12-01", dueDate: "2026-12-20",
  }],
  ["POST", "/payment-vouchers", {
    voucherNumber: `PW-PAY-${Date.now()}`, date: "2026-12-01", beneficiaryName: "اختبار",
    amount: 50, amountILS: 50, currency: "ILS", exchangeRate: 1, paymentMethod: "cash", category: "maintenance",
  }],
  ["POST", "/rent-charges/generate", { contractId: 1, upToDate: "2026-03-01" }],
];

async function seed(): Promise<void> {
  const hash = await hashPassword("probe-pass");
  // Explicit id: the smoke scripts insert fixed ids without advancing the
  // sequence, so a bare insert can collide on the primary key.
  await db.execute(sql`insert into users (id, username, password_hash, name, role)
    values ((select coalesce(max(id), 0) + 1 from users), 'probe', ${hash}, 'Probe', 'admin')
    on conflict (username) do update set password_hash = ${hash}`);
  const [t] = await db.select().from(tenantsTable).where(eq(tenantsTable.id, 1));
  if (!t) {
    await db.insert(tenantsTable).values({ id: 1, name: "مستأجر تشخيصي", phone: "0" });
    const [u] = await db.insert(unitsTable).values({ unitNumber: "P-1", type: "apartment", area: "80", floor: "1", status: "occupied" } as typeof unitsTable.$inferInsert).returning();
    await db.insert(contractsTable).values({
      contractNumber: "P-C1", tenantId: 1, unitId: u.id,
      startDate: "2026-01-01", endDate: "2026-12-31",
      rentAmount: "500", currency: "ILS", exchangeRate: "1", rentAmountILS: "500",
      paymentFrequency: "monthly", status: "active",
    });
    await db.insert(receiptVouchersTable).values({
      voucherNumber: "P-R1", date: "2026-12-01", payerName: "م", tenantId: 1,
      amount: "100", currency: "ILS", exchangeRate: "1", amountILS: "100", paymentMethod: "cash",
    });
  }
}

async function main(): Promise<void> {
  await seed();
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

  let broken = 0;
  for (const [method, path] of ENDPOINTS) {
    const res = await fetch(`${BASE}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
    const body = await res.text();
    const ok = res.status >= 200 && res.status < 300;
    if (!ok) broken++;
    const detail = ok ? `${body.slice(0, 60)}${body.length > 60 ? "…" : ""}` : body.slice(0, 160);
    console.log(`  ${ok ? "✓" : "✗"} ${method} ${path} → HTTP ${res.status}  ${detail}`);
  }

  console.log("\n  — write paths —");
  for (const [method, path, body] of WRITES) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const ok = res.status >= 200 && res.status < 300;
    if (!ok) broken++;
    const label = path === "/receipt-vouchers" ? `${path} (${(body as { paymentMethod: string }).paymentMethod})` : path;
    console.log(`  ${ok ? "✓" : "✗"} ${method} ${label} → HTTP ${res.status}  ${text.slice(0, ok ? 60 : 150)}`);
  }

  console.log(`\n${broken === 0 ? "all probes OK" : `${broken} probe(s) failing`}`);
  server.close();
  await pool.end();
  process.exit(0);
}

main().catch(async (e) => {
  console.error("probe crashed:", e);
  try { await pool.end(); } catch { /* ignore */ }
  process.exit(1);
});
