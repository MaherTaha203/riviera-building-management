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
import { db, pool, usersTable, tenantsTable, unitsTable, contractsTable, receiptVouchersTable, financialMovementsTable, accountsTable, chequesTable, installmentChequeLinksTable, receiptContractSettlementsTable } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import app from "../app";
import { hashPassword } from "../lib/hash";
import { readFileSync } from "node:fs";
import { contractChargeSchedule } from "../lib/receivables";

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
    ["GET", "/cash-fund"],
    ["GET", "/cash-fund/transactions"],
    ["GET", "/ledger/reconcile"],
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

  // Strict isolated HTTP transfer regression: both projections must move and reverse.
  const req = async (method: string, path: string, body?: unknown) => fetch(BASE + path, {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const read = async (path: string): Promise<any> => {
    const response = await req("GET", path);
    if (!response.ok) throw new Error("GET " + path + ": " + response.status);
    return response.json();
  };
  const check = (ok: boolean, name: string) => { if (!ok) failures++; console.log((ok ? "✓ " : "✗ ") + name); };
  // Compare dashboard totals to the actual contracts and cheques listings.
  const assertDashboardTotals = async () => {
    const summary = await read("/dashboard/summary");
    const contracts = await read("/contracts") as Array<{status: string; displaySchedule: {totalILS: number}}>;
    const active = contracts.filter(c => c.status === "active");
    const expected = active.reduce((sum, c) => sum + Math.round(c.displaySchedule.totalILS * 100), 0) / 100;
    check(summary.activeContractTotalILS === expected, "dashboard full contract total matches active contracts list");
    const cheques = await read("/cheques") as Array<{status: string; type: string; amountILS: number}>;
    const pending = cheques.filter(c => c.status === "pending" || c.status === "deposited");
    const sum = (type: string) => pending.filter(c => c.type === type).reduce((n,c) => n + Math.round(Number(c.amountILS) * 100), 0) / 100;
    check(summary.pendingCheques === pending.length, "dashboard unsettled cheque count");
    check(summary.pendingIncomingChequesILS === sum("incoming"), "dashboard incoming outstanding value");
    check(summary.pendingOutgoingChequesILS === sum("outgoing"), "dashboard outgoing outstanding value");
    check(Math.round(summary.pendingChequesTotalILS * 100) === Math.round(sum("incoming") * 100) + Math.round(sum("outgoing") * 100), "dashboard gross outstanding cheque value");
    return summary;
  };
  await assertDashboardTotals();

  // CTR-04 isolated draft round-trip: no charges, cash, or ledger postings.
  const [planTenant] = await db.insert(tenantsTable).values({name: "CTR04 QA", phone: "0"}).returning();
  const [planUnit] = await db.insert(unitsTable).values({unitNumber: "CTR04-QA-" + Date.now(), type: "apartment", area: "100", floor: "1", status: "occupied"} as typeof unitsTable.$inferInsert).returning();
  const [planContract] = await db.insert(contractsTable).values({
    contractNumber: "CTR04-QA-" + Date.now(), tenantId: planTenant.id, unitId: planUnit.id,
    startDate: "2096-04-11", endDate: "2097-04-10", rentAmount: "268000", rentAmountILS: "268000",
    currency: "ILS", exchangeRate: "1", paymentFrequency: "monthly", rentBasis: "annual", paymentCount: 12, status: "active",
  }).returning();
  const planPath = "/contracts/" + planContract.id + "/payment-plans";
  const initialPlan = await read(planPath);
  check(initialPlan.latest === null && initialPlan.agreement.total === "268000.00", "new plan reads original full-term contract total");
  const beforeDraft = await read("/dashboard/summary");
  const beforeStatement = await read("/account-statements?tenantId=" + planTenant.id);
  const planRows = [
    {dueDate: "2096-04-11", amount: "50000",paymentMethod:"cheque"},
    {dueDate: "2096-04-11", amount: "60000",paymentMethod:"cash"},
    {dueDate: "2097-01-15", amount: "58000"},
    {dueDate: "2097-04-10", amount: "100000"},
  ];
  check((await req("POST", planPath + "/draft", {expectedRevision: 0, rows: [{dueDate: "2097-04-11", amount: "1"}]})).status === 400, "draft rejects out-of-term date");
  check((await req("POST", planPath + "/draft", {expectedRevision: 0, rows: [{dueDate: "2097-04-10", amount: "268001"}]})).status === 400, "draft rejects overscheduling");
  check((await req("POST",planPath+"/draft",{expectedRevision:0,rows:[{dueDate:"2096-04-11",amount:"1",paymentMethod:"invalid"}]})).status===400,"draft rejects invalid payment method");
  const firstDraft = await req("POST", planPath + "/draft", {expectedRevision: 0, rows: planRows.slice(0, 3)});
  if (firstDraft.status !== 201) throw new Error("draft fixture: " + firstDraft.status + " " + await firstDraft.text());
  const draft = await firstDraft.json() as { complete: boolean; difference: string };
  check(!draft.complete && draft.difference === "100000.00", "partial draft stores exact unplanned amount");
  check((await req("POST",planPath+"/approve",{expectedRevision:1})).status===400,"incomplete draft cannot be approved");
  const races = await Promise.all([req("POST", planPath + "/draft", {expectedRevision: 1, rows: planRows}), req("POST", planPath + "/draft", {expectedRevision: 1, rows: planRows})]);
  check(races.map(x => x.status).sort().join(",") === "201,409", "concurrent draft revisions cannot overwrite each other");
  const saved = await read(planPath);
  check(saved.installments[0].paymentMethod==="cheque"&&saved.installments[1].paymentMethod==="cash","agreed methods persist independently per installment");
  check(saved.latest.revision === 2 && saved.latest.status === "draft" && saved.revisions.length === 2, "draft versions retained");
  check(saved.installments.length === 4 && new Set(saved.installments.map((x: {id: number}) => x.id)).size === 4, "same-day payments have distinct stored identities");
  check((await read("/rent-charges?contractId=" + planContract.id)).length === 0, "saving draft does not generate rent charges");
  const afterDraft = await read("/dashboard/summary");
  const afterStatement = await read("/account-statements?tenantId=" + planTenant.id);
  for (const key of ["activeContractTotalILS", "totalReceivableILS", "cashBalanceILS", "totalBankBalanceILS", "pendingChequesTotalILS"]) {
    check(beforeDraft[key] === afterDraft[key], "draft preserves dashboard " + key);
  }
  check(beforeStatement.closingBalance === afterStatement.closingBalance, "draft preserves tenant statement balance");
  check((await fetch(BASE + planPath)).status === 401, "payment plan requires authentication");

  // CTR-05: actual approval and generation. No financial changes on approval.
  const approval = await req("POST",planPath+"/approve",{expectedRevision:2});
  if(!approval.ok) throw new Error("approval failed "+approval.status+" "+await approval.text());
  check((await read(planPath)).latest.status==="approved","complete plan approved");
  check((await read("/rent-charges?contractId="+planContract.id)).length===0,"approval does not issue charges");
  check((await req("POST",planPath+"/draft",{expectedRevision:2,rows:planRows})).status===201,"unissued approved schedule permits a new draft");
  const reviewDraft = await read(planPath);
  check(reviewDraft.active?.revision===2 && reviewDraft.latest?.revision===3 && reviewDraft.latest?.status==="draft","new draft preserves the active approval");
  check((await read("/rent-charges?contractId="+planContract.id)).length===0,"revision draft does not issue charges");
  check((await req("POST",planPath+"/approve",{expectedRevision:3})).ok,"unissued revision can be approved explicitly");
  const revised = await read(planPath);
  check(revised.active?.revision===3 && revised.revisions.find((p:{revision:number})=>p.revision===2)?.status==="superseded","approval retains old plan and activates new version");
  check((await req("PATCH","/contracts/"+planContract.id,{rentAmount:269000})).status===409,"approved agreement cannot be silently repriced");
  const manualContract=(await read("/contracts")).find((x:{id:number})=>x.id===planContract.id);
  check(manualContract.manualPaymentSchedule?.count===4 && manualContract.manualPaymentSchedule?.uniform===false && manualContract.manualPaymentSchedule?.totalILS===268000,"contract list shows approved manual installments");
  check((await req("POST","/rent-charges/generate",{contractId:planContract.id,fromDate:"2096-04-10",upToDate:"2097-04-10"})).status===400,"reject range outside contract");
  check((await req("POST","/rent-charges/generate",{contractId:planContract.id,fromDate:"2097-02-30",upToDate:"2097-04-10"})).status===400,"reject impossible calendar date");
  const beforeTerm=await req("POST","/rent-charges/generate",{contractId:planContract.id,upToDate:"2096-04-10"});
  check(beforeTerm.ok && (await beforeTerm.json() as unknown[]).length===0,"legacy end-only range before term remains a no-op");
  const firstGeneration=await req("POST","/rent-charges/generate",{contractId:planContract.id,fromDate:"2096-04-11",upToDate:"2096-04-11"});
  if(!firstGeneration.ok) throw new Error("manual generation "+firstGeneration.status+" "+await firstGeneration.text());
  const firstRows=await firstGeneration.json() as Array<{id:number;paymentInstallmentId:number;dueDate:string;amountILS:number}>;
  check(firstRows.length===2 && firstRows.reduce((n,r)=>n+r.amountILS,0)===110000 && new Set(firstRows.map(r=>r.paymentInstallmentId)).size===2,"two same-day independent charges");
  check((await req("POST",planPath+"/draft",{expectedRevision:3,rows:planRows})).status===409,"issued schedule cannot be replaced by draft");
  check((await read(planPath)).active?.revision===3,"rejected revision preserves active approval");
  const restGeneration=await req("POST","/rent-charges/generate",{contractId:planContract.id});
  if(!restGeneration.ok) throw new Error("full-term manual generation "+restGeneration.status+" "+await restGeneration.text());
  const remainingRows=await restGeneration.json() as Array<{id:number;amountILS:number}>;
  check(remainingRows.length===2,"default manual generation reaches contract end");
  const repeat=await req("POST","/rent-charges/generate",{contractId:planContract.id});
  check(repeat.ok && (await repeat.json() as unknown[]).length===0,"manual installment generation idempotent");
  const manualCharges=await read("/rent-charges?contractId="+planContract.id) as Array<{id:number;amountILS:number;dueDate:string}>;
  check(manualCharges.length===4 && manualCharges.reduce((n,c)=>n+c.amountILS,0)===268000,"manual charges equal full agreement");
  check((await read("/account-statements?tenantId="+planTenant.id)).closingBalance===268000,"tenant statement matches approved manual charges");
  const recognitionRows=await db.select({date:financialMovementsTable.txnDate,amount:financialMovementsTable.amountILS})
    .from(financialMovementsTable).innerJoin(accountsTable,eq(accountsTable.id,financialMovementsTable.accountId))
    .where(and(eq(financialMovementsTable.sourceType,"rent_charge"),eq(financialMovementsTable.relatedPartyType,"tenant"),
      eq(financialMovementsTable.relatedPartyId,planTenant.id),eq(financialMovementsTable.direction,"debit"),eq(accountsTable.code,"4000")));
  const originalPeriods=contractChargeSchedule(planContract,planContract.endDate);
  check(originalPeriods.every(p=>Math.round(recognitionRows.filter(r=>r.date===p.periodStart).reduce((n,r)=>n+Number(r.amount),0)*100)===Math.round(p.amountILS*100)),"manual plan preserves original rent revenue per period");
  check((await req("PATCH","/rent-charges/"+firstRows[0].id,{amountILS:1})).status===409,"reject destructive direct edit to manual charge");
  check((await req("POST","/rent-charges/"+firstRows[0].id+"/cancel")).status===409,"reject direct cancellation of manual charge");
  const generatedSummary=await assertDashboardTotals();
  check(generatedSummary.activeContractTotalILS===afterDraft.activeContractTotalILS,"generation preserves total contract value");
  check(generatedSummary.cashBalanceILS===afterDraft.cashBalanceILS,"generation does not move cash");
  check((await read("/reports/trial-balance?asOf=2097-04-10")).balanced===true,"manual accrual entries balance");


  // REC-INT-02: direct link fixture only in the isolated endpoint probe.
  // Test the real HTTP revision/preview/generation routes, not a mocked guard.
  const [linkTenant]=await db.insert(tenantsTable).values({name:"REC-INT-02 QA",phone:"0"}).returning();
  const [linkUnit]=await db.insert(unitsTable).values({unitNumber:"REC-INT-02-QA-"+Date.now(),area:"50",floor:"1",status:"occupied"}).returning();
  const [linkContract]=await db.insert(contractsTable).values({contractNumber:"REC-INT-02-QA-"+Date.now(),tenantId:linkTenant.id,unitId:linkUnit.id,startDate:"2096-04-11",endDate:"2097-04-10",rentAmount:"1000",rentAmountILS:"1000",currency:"ILS",exchangeRate:"1",rentBasis:"annual",paymentFrequency:"monthly",paymentCount:12,status:"active"}).returning();
  const linkPath="/contracts/"+linkContract.id+"/payment-plans";
  const linkRows=[{dueDate:"2096-04-11",amount:"500",paymentMethod:"cheque"},{dueDate:"2097-04-10",amount:"500",paymentMethod:"cash"}];
  const linkApproved=await req("POST",linkPath+"/replace",{expectedRevision:0,rows:linkRows});
  if(!linkApproved.ok)throw Error("REC-INT-02 fixture approval "+linkApproved.status+" "+await linkApproved.text());
  const activeLinkPlan=await read(linkPath);
  const protectedId=activeLinkPlan.installments[0].id;
  const draftWithLink=await req("POST",linkPath+"/draft",{expectedRevision:1,rows:linkRows});
  if(!draftWithLink.ok)throw Error("REC-INT-02 fixture draft "+draftWithLink.status);
  const makeLinkFixture=async(label:string,amount:string,tenantId=linkTenant.id)=>{
    const [v]=await db.insert(receiptVouchersTable).values({voucherNumber:"REC-INT-QA-"+label+"-"+Date.now(),date:fx.today,payerName:"QA",tenantId,amount,amountILS:amount,currency:"ILS",exchangeRate:"1",paymentMethod:"cheque",chequeNumber:label,bankName:"QA",chequeDate:fx.today,dueDate:linkRows[0].dueDate}).returning();
    const [c]=await db.insert(chequesTable).values({chequeNumber:label,type:"incoming",tenantId,amount,amountILS:amount,currency:"ILS",exchangeRate:"1",bankName:"QA",drawerName:"QA",chequeDate:fx.today,dueDate:linkRows[0].dueDate,status:"pending",receiptVoucherId:v.id}).returning();
    return {v,c};
  };
  const firstLink=await makeLinkFixture("REC-INT-03-A","200");
  const fixtureCheque=firstLink.c;
  const linkRequest={chequeId:fixtureCheque.id,receiptVoucherId:firstLink.v.id,installmentId:protectedId,expectedActiveRevision:1,reason:"Synthetic link review"};
  const linkEndpoint=linkPath+"/link-cheque";
  const countBefore=Number((await db.select({n:sql<string>`count(*)`}).from(financialMovementsTable))[0].n);
  check((await req("POST",linkEndpoint,{...linkRequest,expectedActiveRevision:2})).status===409,"REC-INT-03 rejects stale active revision");
  check((await req("POST",linkEndpoint,{...linkRequest,receiptVoucherId:2147483647})).status===404,"REC-INT-03 rejects missing receipt");
  const linkRace=await Promise.all([req("POST",linkEndpoint,linkRequest),req("POST",linkEndpoint,linkRequest)]);
  check(linkRace.map(r=>r.status).sort().join(",")==="200,201","REC-INT-03 concurrent link is idempotent");
  check((await read("/receipt-vouchers/"+firstLink.v.id)).contractId===linkContract.id,"REC-INT-03 receipt explicitly attributed to contract");
  check((await req("POST",linkEndpoint,{...linkRequest,installmentId:activeLinkPlan.installments[1].id})).status===409,"REC-INT-03 rejects reassignment of original cheque");
  const split=await makeLinkFixture("REC-INT-03-B","300");
  check((await req("POST",linkEndpoint,{...linkRequest,chequeId:split.c.id,receiptVoucherId:split.v.id})).status===201,"REC-INT-03 accepts second cheque on same installment");
  const excess=await makeLinkFixture("REC-INT-03-C","1");
  check((await req("POST",linkEndpoint,{...linkRequest,chequeId:excess.c.id,receiptVoucherId:excess.v.id})).status===409,"REC-INT-03 rejects nominal overlink");
  const wrong=await makeLinkFixture("REC-INT-03-D","1",planTenant.id);
  check((await req("POST",linkEndpoint,{...linkRequest,chequeId:wrong.c.id,receiptVoucherId:wrong.v.id})).status===409,"REC-INT-03 rejects cross-tenant link");
  check((await req("PATCH","/receipt-vouchers/"+firstLink.v.id,{contractId:planContract.id})).status===409,"REC-INT-03 protects linked receipt attribution");
  check((await req("DELETE","/receipt-vouchers/"+firstLink.v.id)).status===409,"REC-INT-03 protects linked receipt from deletion");
  check((await req("PATCH","/cheques/"+fixtureCheque.id,{dueDate:"2096-04-12"})).status===409,"REC-INT-03 protects original cheque due date");
  check((await req("PATCH","/cheques/"+fixtureCheque.id,{status:"cleared"})).status===409,"REC-INT-03 prevents legacy FIFO settlement bypass");
  check(Number((await db.select({n:sql<string>`count(*)`}).from(financialMovementsTable))[0].n)===countBefore,"REC-INT-03 identity link does not post financial movements");
  // Remove rejected synthetic test documents only; keep linked fixtures.
  for(const x of [excess,wrong]){await db.delete(chequesTable).where(eq(chequesTable.id,x.c.id));await db.delete(receiptVouchersTable).where(eq(receiptVouchersTable.id,x.v.id));}
  const linkedBefore=await read(linkPath);
  const ledgerCount=async()=>Number((await db.select({n:sql<string>`count(*)`}).from(financialMovementsTable))[0].n);
  const beforeLinkGuard=await ledgerCount();
  check(linkedBefore.scheduleRevisionBlocked===true&&linkedBefore.linkReviewRequired===false&&linkedBefore.linkedCheques[0].installmentId===protectedId,"linked cheque remains visible when a newer draft exists");
  for(const endpoint of ["draft","replace","approve"]){
    check((await req("POST",linkPath+"/"+endpoint,{expectedRevision:2,rows:linkRows})).status===409,"REC-INT-02 blocks "+endpoint+" with actual cheque");
  }
  for(const endpoint of ["reschedule","amendment"]){
    const protectedContext=await read(linkPath+"/"+endpoint);
    check(protectedContext.locked.length===1&&protectedContext.locked[0].carriedInstallmentId===protectedId&&protectedContext.locked[0].carriedChargeId===null,"REC-INT-02 "+endpoint+" preview freezes original linked row without issuing charge");
  }
  check((await req("PATCH","/cheques/"+fixtureCheque.id,{status:"bounced"})).ok,"uncollected fixture cheque can bounce");
  check((await req("POST",linkPath+"/approve",{expectedRevision:2})).status===409,"bounced cheque still protects installment identity");
  const linkedAfter=await read(linkPath);
  check(linkedAfter.active.id===linkedBefore.active.id&&linkedAfter.latest.id===linkedBefore.latest.id&&linkedAfter.linkedCheques[0].chequeId===fixtureCheque.id&&linkedAfter.linkedCheques[0].chequeStatus==="bounced","rejected revisions retain active plan and original cheque identity");
  check(await ledgerCount()===beforeLinkGuard,"rejected revisions and uncollected bounce do not post money");
  const linkGeneration=await req("POST","/rent-charges/generate",{contractId:linkContract.id,upToDate:linkRows[0].dueDate});
  if(!linkGeneration.ok)throw Error("REC-INT-02 linked generation "+linkGeneration.status+" "+await linkGeneration.text());
  const generatedLinkCharges=await linkGeneration.json() as Array<{paymentInstallmentId:number;amountILS:number}>;
  check(generatedLinkCharges.length===1&&generatedLinkCharges[0].paymentInstallmentId===protectedId&&generatedLinkCharges[0].amountILS===500,"generation uses original protected installment without changing amount");
  const repeatedLinkGeneration=await req("POST","/rent-charges/generate",{contractId:linkContract.id,upToDate:linkRows[0].dueDate});
  check(repeatedLinkGeneration.ok&&(await repeatedLinkGeneration.json() as unknown[]).length===0,"protected generation remains idempotent");
  // A synthetic link to the newer draft must not be silently mapped by date.
  const [draftCheque]=await db.insert(chequesTable).values({chequeNumber:"REC-INT-02-DRAFT-QA",type:"incoming",tenantId:linkTenant.id,amount:"500",amountILS:"500",bankName:"QA",drawerName:"QA",chequeDate:fx.today,dueDate:linkRows[0].dueDate,status:"pending"}).returning();
  const draftId=linkedAfter.installments[0].id;
  await db.insert(installmentChequeLinksTable).values({chequeId:draftCheque.id,paymentInstallmentId:draftId,createdBy:activeLinkPlan.active.createdBy});
  check((await read(linkPath)).linkReviewRequired===true,"nonactive installment link flagged for review");
  const beforeInvalidGeneration=await ledgerCount();
  check((await req("POST","/rent-charges/generate",{contractId:linkContract.id})).status===409,"generation rejects link to inactive revision");
  check(await ledgerCount()===beforeInvalidGeneration,"rejected generation creates no ledger entries");
  // Remove only the deliberate invalid synthetic link, so later global probes
  // operate on coherent fixture state; the real linked bounced cheque remains.
  await db.delete(installmentChequeLinksTable).where(eq(installmentChequeLinksTable.chequeId,draftCheque.id));
  await db.delete(chequesTable).where(eq(chequesTable.id,draftCheque.id));

  // REC-INT-04–07: real API, same-currency USD cheques with different
  // booking FX, independently linked to one issued installment. No customer data.
  const fxDay=new Date(Date.parse(fx.today+"T00:00:00Z")-86400000).toISOString().slice(0,10);
  const [fxTenant]=await db.insert(tenantsTable).values({name:"REC-FX QA",phone:"0"}).returning();
  const [fxUnit]=await db.insert(unitsTable).values({unitNumber:"REC-FX-QA-"+Date.now(),floor:"1",area:"50",status:"occupied"}).returning();
  const fxEnd=new Date(fxDay+"T00:00:00Z");fxEnd.setUTCFullYear(fxEnd.getUTCFullYear()+1);fxEnd.setUTCDate(fxEnd.getUTCDate()-1);
  const [fxContract]=await db.insert(contractsTable).values({contractNumber:"REC-FX-QA-"+Date.now(),tenantId:fxTenant.id,unitId:fxUnit.id,startDate:fxDay,endDate:fxEnd.toISOString().slice(0,10),rentAmount:"100",rentAmountILS:"360",currency:"USD",exchangeRate:"3.6",rentBasis:"annual",paymentFrequency:"annually",paymentCount:1,status:"active"}).returning();
  const fxPath="/contracts/"+fxContract.id+"/payment-plans";
  const fxApproved=await req("POST",fxPath+"/replace",{expectedRevision:0,rows:[{dueDate:fxDay,amount:"100",paymentMethod:"cheque"}]});
  if(!fxApproved.ok)throw Error("REC FX approval "+fxApproved.status+" "+await fxApproved.text());
  const fxPlan=await read(fxPath), fxInstallment=fxPlan.installments[0].id;
  const fxBankResponse=await req("POST","/bank-accounts",{bankName:"REC FX QA",accountNumber:"REC-FX-"+Date.now(),accountName:"QA",currency:"ILS"});
  if(!fxBankResponse.ok)throw Error("REC FX bank "+fxBankResponse.status+" "+await fxBankResponse.text());
  const fxBank=await fxBankResponse.json() as {id:number};
  const fxBankBalance=async()=>Number((await read("/bank-accounts/"+fxBank.id)).balanceILS);
  const makeFX=async(label:string,amount:string,rate:string,booked:string)=>{
    const [v]=await db.insert(receiptVouchersTable).values({voucherNumber:"REC-FX-"+label+"-"+Date.now(),date:fxDay,payerName:"FX QA",tenantId:fxTenant.id,amount,amountILS:booked,currency:"USD",exchangeRate:rate,paymentMethod:"cheque",chequeNumber:label,bankName:"QA",chequeDate:fxDay,dueDate:fxDay}).returning();
    const [c]=await db.insert(chequesTable).values({chequeNumber:label,type:"incoming",tenantId:fxTenant.id,amount,amountILS:booked,currency:"USD",exchangeRate:rate,bankName:"QA",drawerName:"QA",chequeDate:fxDay,dueDate:fxDay,status:"pending",receiptVoucherId:v.id}).returning();
    const link=await req("POST",fxPath+"/link-cheque",{chequeId:c.id,receiptVoucherId:v.id,installmentId:fxInstallment,expectedActiveRevision:1,reason:"FX QA"});
    if(!link.ok)throw Error("REC FX link "+link.status+" "+await link.text());
    return {v,c};
  };
  const positiveFX=await makeFX("FX-A","60","3.7","222"),negativeFX=await makeFX("FX-B","40","3.5","140");
  const fxGenerate=await req("POST","/rent-charges/generate",{contractId:fxContract.id,upToDate:fxDay});
  if(!fxGenerate.ok)throw Error("REC FX generate "+fxGenerate.status+" "+await fxGenerate.text());
  const fxCharge=async()=> (await read("/rent-charges?contractId="+fxContract.id))[0];
  const fxBalance=async()=> (await read("/contracts")).find((c:{id:number})=>c.id===fxContract.id).contractualBalance;
  const fxStatement=async()=> (await read("/account-statements?tenantId="+fxTenant.id)).closingBalance;
  const event=(attemptNumber:number,eventType:string,bankAccountId:number|null=fxBank.id,actualBookedCents:number|null=eventType==="cleared"?22200:null)=>({attemptNumber,eventType,eventDate:fxDay,requestKey:attemptNumber+"-"+eventType,reason:"Synthetic lifecycle",bankAccountId,actualBookedCents});
  const eventPath=(c:{id:number})=>"/cheques/"+c.id+"/collection-events";
  const doEvent=async(c:{id:number},body:ReturnType<typeof event>,expected=201)=>{
    const r=await req("POST",eventPath(c),body);if(r.status!==expected)throw Error("REC lifecycle "+body.eventType+" HTTP "+r.status+" "+await r.text());return r.json();
  };
  await doEvent(positiveFX.c,event(1,"cleared"),409);
  await doEvent(positiveFX.c,event(1,"presented"));
  check(await fxBankBalance()===0&&(await fxCharge()).allocatedILS===0,"REC-INT-06 presentation posts no money");
  check((await req("PATCH","/cheques/"+positiveFX.c.id,{status:"bounced"})).status===409,"REC-INT-06 rejects generic PATCH after presentation");
  const clears=await Promise.all([req("POST",eventPath(positiveFX.c),event(1,"cleared")),req("POST",eventPath(positiveFX.c),event(1,"cleared"))]);
  if(clears.some(r=>!r.ok))throw Error("REC FX clear "+(await Promise.all(clears.map(r=>r.text()))).join(" | "));
  check(clears.map(r=>r.status).sort().join(",")==="200,201","REC-INT-06 concurrent clear posts exactly once");
  const firstSettlement=(await db.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,positiveFX.v.id)))[0];
  check(Number(firstSettlement.settlementILS)===216&&Number(firstSettlement.bookedAppliedILS)===222&&Number(firstSettlement.unallocatedBookedILS)===0,"REC-INT-04 positive FX separated");
  check(await fxBankBalance()===222&&(await fxCharge()).allocatedILS===216&&await fxStatement()===144&&(await fxBalance()).remainingContractILS===144,"REC-INT-07 positive FX consistent bank, charge, contract and statement");
  const repeatFX=await req("POST","/rent-charges/generate",{contractId:fxContract.id,upToDate:fxDay});
  check(repeatFX.ok&&(await fxCharge()).allocatedILS===216,"REC-INT-05 FX is not reused by FIFO");
  await doEvent(negativeFX.c,event(1,"presented"));await doEvent(negativeFX.c,event(1,"cleared",fxBank.id,14000));
  const secondSettlement=(await db.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,negativeFX.v.id)))[0];
  check(Number(secondSettlement.settlementILS)===144&&Number(secondSettlement.bookedAppliedILS)===140&&Number(secondSettlement.unallocatedBookedILS)===0,"REC-INT-04 negative FX separated");
  check(await fxBankBalance()===362&&(await fxCharge()).allocatedILS===360&&await fxStatement()===0&&(await fxBalance()).remainingContractILS===0,"REC-INT-07 split cheques settle exact contract, bank reflects actual booked amount");
  // Close the original collection day, then record the actual bank return
  // tomorrow without reopening or modifying the original financial period.
  const fxPeriodRes=await req("POST","/financial-periods",{label:"REC-INT historical collection QA",startDate:fxDay,endDate:fxDay});
  if(!fxPeriodRes.ok)throw Error("REC FX period "+fxPeriodRes.status+" "+await fxPeriodRes.text());
  const fxPeriod=await fxPeriodRes.json() as {id:number};
  const fxPeriodPath="/financial-periods/"+fxPeriod.id;
  const closed=await req("POST",fxPeriodPath+"/close");
  if(!closed.ok)throw Error("REC FX close "+closed.status+" "+await closed.text());
  const oldTrial=await read("/reports/trial-balance?asOf="+fxDay);
  const oldStatement=await read("/account-statements?tenantId="+fxTenant.id+"&to="+fxDay);
  const returnCount=await ledgerCount();
  await doEvent(positiveFX.c,event(1,"returned"),409);
  check(await ledgerCount()===returnCount&&await fxBankBalance()===362&&(await fxCharge()).allocatedILS===360,"REC-INT-09 closed-day return rejected atomically");
  await doEvent(positiveFX.c,{...event(1,"returned"),eventDate:fx.today});
  check(JSON.stringify(await read("/reports/trial-balance?asOf="+fxDay))===JSON.stringify(oldTrial),"REC-INT-09 closed historical trial balance unchanged after actual return");
  check(JSON.stringify(await read("/account-statements?tenantId="+fxTenant.id+"&to="+fxDay))===JSON.stringify(oldStatement),"REC-INT-09 historical statement unchanged after actual return");
  check(await fxBankBalance()===140&&(await fxCharge()).allocatedILS===144&&await fxStatement()===216&&(await fxBalance()).remainingContractILS===216,"REC-INT-06 actual return reverses only its original settlement");
  await doEvent(positiveFX.c,{...event(1,"returned"),eventDate:fx.today},200);
  await doEvent(positiveFX.c,{...event(2,"requested",null),eventDate:fx.today});
  check(await fxBankBalance()===140&&(await fxCharge()).allocatedILS===144,"REC-INT-06 retry request is not collection");
  await doEvent(positiveFX.c,{...event(2,"presented"),eventDate:fx.today});await doEvent(positiveFX.c,{...event(2,"cleared",fxBank.id,22500),eventDate:fx.today});
  const retryEvents=await read(eventPath(positiveFX.c));
  check(retryEvents.events.length===6&&retryEvents.events.every((e:{originalDueDate:string})=>e.originalDueDate===fxDay),"REC-INT-06 immutable original due date and all six events retained");
  check(await fxBankBalance()===365&&(await fxCharge()).allocatedILS===360&&await fxStatement()===0&&(await fxBalance()).remainingContractILS===0,"REC-INT-07 same cheque recollection settles once and balances agree");
  const originalCheque=(await read("/cheques")).find((c:{id:number})=>c.id===positiveFX.c.id);
  check(originalCheque.amountILS===222&&originalCheque.actualCollectedILS===225&&(await read("/receipt-vouchers/"+positiveFX.v.id)).amountILS===222,"REC-INT-06 new actual exchange value preserves original cheque and receipt booking");
  const allFxLegs=await db.select({code:accountsTable.code,kind:accountsTable.kind,amount:financialMovementsTable.amountILS,direction:financialMovementsTable.direction}).from(financialMovementsTable).innerJoin(accountsTable,eq(accountsTable.id,financialMovementsTable.accountId)).where(sql`${financialMovementsTable.sourceType}='cheque' and ${financialMovementsTable.sourceId} in (${positiveFX.c.id},${negativeFX.c.id})`);
  const sum=(code:string)=>allFxLegs.filter(m=>m.code===code).reduce((n,m)=>n+(m.direction==="credit"?1:-1)*Math.round(Number(m.amount)*100),0);
  check(sum("1100")===-36000&&sum("4200")===-900&&sum("5200")===400,"REC-INT-07 FX accounts and receivable journal net exactly");
  check(allFxLegs.reduce((n,m)=>n+(m.direction==="credit"?1:-1)*Math.round(Number(m.amount)*100),0)===0,"REC-INT-07 collection and return journal groups balanced");
  const fxStatementRows=(await read("/account-statements?tenantId="+fxTenant.id)).entries;
  check(fxStatementRows.filter((e:{referenceId:number;referenceType:string})=>e.referenceType==="receipt_voucher"&&e.referenceId===positiveFX.v.id).length===3,"REC-INT-07 statement preserves both collections and return");

  const reopened=await req("POST",fxPeriodPath+"/reopen");
  if(!reopened.ok)throw Error("REC FX reopen "+reopened.status+" "+await reopened.text());

  // REC-INT-03/05 direct receipts: cash, bank and a reserved cheque can pay
  // one installment in the same currency, without cross-contract FIFO.
  const [directTenant]=await db.insert(tenantsTable).values({name:"REC DIRECT QA",phone:"0"}).returning();
  const [directUnit]=await db.insert(unitsTable).values({unitNumber:"REC-DIRECT-"+Date.now(),floor:"1",area:"50",status:"occupied"}).returning();
  const [directContract]=await db.insert(contractsTable).values({contractNumber:"REC-DIRECT-"+Date.now(),tenantId:directTenant.id,unitId:directUnit.id,startDate:fx.today,endDate:fxEnd.toISOString().slice(0,10),rentAmount:"100",rentAmountILS:"360",currency:"USD",exchangeRate:"3.6",rentBasis:"annual",paymentFrequency:"monthly",status:"active"}).returning();
  const directPlanPath="/contracts/"+directContract.id+"/payment-plans";
  const directApproval=await req("POST",directPlanPath+"/replace",{expectedRevision:0,rows:[{dueDate:fx.today,amount:"100"}]});
  if(!directApproval.ok)throw Error("REC direct approval "+directApproval.status+" "+await directApproval.text());
  const directInstallment=(await read(directPlanPath)).activeInstallments[0].id;
  const directGen=await req("POST","/rent-charges/generate",{contractId:directContract.id,upToDate:fx.today});
  if(!directGen.ok)throw Error("REC direct generation "+directGen.status+" "+await directGen.text());
  const directCharge=(await directGen.json() as Array<{id:number}>)[0];
  const directPath=directPlanPath+"/collect-direct";
  const cashStart=Number((await read("/cash-fund")).balanceILS),bankStart=await fxBankBalance();
  const reconStart=(await read("/ledger/reconcile")).lines as Array<{accountId:number;deltaILS:number}>;
  const directBody={installmentId:directInstallment,expectedActiveRevision:1,date:fx.today,currency:"USD",nominalCents:2500,bookedCents:9500,method:"cash",bankAccountId:null,requestKey:"rec-direct-cash",reason:"QA direct settlement"};
  const directRace=await Promise.all([req("POST",directPath,directBody),req("POST",directPath,directBody)]);
  if(directRace.some(r=>!r.ok))throw Error("REC direct cash "+(await Promise.all(directRace.map(r=>r.text()))).join(" | "));
  const directResults=await Promise.all(directRace.map(r=>r.json())) as Array<{receiptVoucherId:number}>;
  check(directRace.map(r=>r.status).sort().join(",")==="200,201"&&directResults[0].receiptVoucherId===directResults[1].receiptVoucherId,"REC-INT-05 direct cash concurrent creation is idempotent");
  const directReceipt=directResults[0].receiptVoucherId;
  check((await req("POST","/rent-charges/"+directCharge.id+"/adjustments",{requestKey:"rec-direct-adjust-before-link",effectiveDate:fx.today,reason:"QA scoped refusal",deltaCents:-100,expectedAmountCents:36000,expectedAllocatedCents:9000})).status===409,"REC-INT-05 scoped cash alone protects charge adjustment");
  check(Number((await read("/cash-fund")).balanceILS)===cashStart+95&&(await read("/rent-charges?contractId="+directContract.id))[0].allocatedILS===90,"REC-INT-05 direct cash separates actual amount from contractual value");
  check((await req("POST",directPath,{...directBody,bookedCents:9600})).status===409,"REC-INT-05 conflicting request key rejected");
  const [directVoucher]=await db.insert(receiptVouchersTable).values({voucherNumber:"REC-DIRECT-QA-"+Date.now(),date:fx.today,payerName:"QA",tenantId:directTenant.id,amount:"40",amountILS:"148",currency:"USD",exchangeRate:"3.7",paymentMethod:"cheque",chequeNumber:"REC-DIRECT-QA",bankName:"QA",chequeDate:fx.today,dueDate:fx.today}).returning();
  const [directCheque]=await db.insert(chequesTable).values({chequeNumber:"REC-DIRECT-QA",type:"incoming",tenantId:directTenant.id,amount:"40",amountILS:"148",currency:"USD",exchangeRate:"3.7",bankName:"QA",drawerName:"QA",chequeDate:fx.today,dueDate:fx.today,status:"pending",receiptVoucherId:directVoucher.id}).returning();
  const directLink=await req("POST",directPlanPath+"/link-cheque",{chequeId:directCheque.id,receiptVoucherId:directVoucher.id,installmentId:directInstallment,expectedActiveRevision:1,reason:"QA split"});
  if(!directLink.ok)throw Error("REC direct link "+directLink.status+" "+await directLink.text());
  const bankBody={...directBody,method:"bank_transfer",bankAccountId:fxBank.id,requestKey:"rec-direct-bank",nominalCents:3500,bookedCents:11900};
  check((await req("POST",directPath,{...bankBody,nominalCents:3600})).status===409,"REC-INT-05 protects nominal reservation for pending linked cheque");
  const directBank=await req("POST",directPath,bankBody);
  if(!directBank.ok)throw Error("REC direct bank "+directBank.status+" "+await directBank.text());
  check(await fxBankBalance()===bankStart+119&&(await read("/rent-charges?contractId="+directContract.id))[0].allocatedILS===216,"REC-INT-05 direct bank settlement respects protected installment");
  check((await read("/account-statements?tenantId="+directTenant.id)).closingBalance===144,"REC-INT-07 cash and bank statement uses contractual not booked amount");
  check((await req("PATCH","/receipt-vouchers/"+directReceipt,{notes:"blocked"})).status===409&&(await req("DELETE","/receipt-vouchers/"+directReceipt)).status===409,"REC-INT-05 direct settlement cannot be mutated or deleted via legacy voucher route");
  check((await req("GET",directPlanPath+"/reschedule")).status===409,"REC-INT-05 direct settlement protects agreement revision");
  await doEvent(directCheque,{...event(1,"presented"),eventDate:fx.today});
  await doEvent(directCheque,{...event(1,"cleared",fxBank.id,14800),eventDate:fx.today});
  check(await fxBankBalance()===bankStart+267&&(await read("/rent-charges?contractId="+directContract.id))[0].allocatedILS===360&&(await read("/account-statements?tenantId="+directTenant.id)).closingBalance===0,"REC-INT-05 mixed cash bank cheque exact settlement");
  const directCurrent=(await read("/contracts")).find((c:{id:number})=>c.id===directContract.id).contractualBalance;
  check(directCurrent.remainingContractILS===0&&directCurrent.creditILS===0,"REC-INT-07 no false FX credit on mixed receipts");
  check((await req("POST","/rent-charges/"+directCharge.id+"/adjustments",{requestKey:"rec-direct-adjust-001",effectiveDate:fx.today,reason:"QA refuse",deltaCents:-100,expectedAmountCents:36000,expectedAllocatedCents:36000})).status===409,"REC-INT-05 protected settlement cannot be released through generic adjustment");
  const reverseBody={date:fx.today,requestKey:"direct-void-qa-001",reason:"QA documented cancellation",expectedBookedCents:9500,expectedSettlementCents:9000};
  const reversePath="/receipt-vouchers/"+directReceipt+"/reverse-scoped";
  const reverseRace=await Promise.all([req("POST",reversePath,reverseBody),req("POST",reversePath,reverseBody)]);
  if(reverseRace.some(r=>!r.ok))throw Error("REC direct reverse "+(await Promise.all(reverseRace.map(r=>r.text()))).join(" | "));
  check(reverseRace.map(r=>r.status).sort().join(",")==="200,201","REC-INT-06 direct receipt reversal exactly once");
  check(Number((await read("/cash-fund")).balanceILS)===cashStart&&(await read("/account-statements?tenantId="+directTenant.id)).closingBalance===90&&(await read("/rent-charges?contractId="+directContract.id))[0].allocatedILS===270,"REC-INT-06 reversal reopens only original allocated amount");
  check((await req("POST",reversePath,{...reverseBody,reason:"different"})).status===409,"REC-INT-06 refuses different reversal for same receipt");
  check((await read("/receipt-vouchers")).find((v:{id:number})=>v.id===directReceipt).voided===true,"REC-INT-06 original receipt retained and marked voided");
  const corrected=await req("POST",directPath,{...directBody,requestKey:"rec-direct-cash-replacement",bookedCents:9250});
  if(!corrected.ok)throw Error("REC direct replacement "+corrected.status+" "+await corrected.text());
  check(Number((await read("/cash-fund")).balanceILS)===cashStart+92.5&&(await read("/account-statements?tenantId="+directTenant.id)).closingBalance===0,"REC-INT-06 corrected receipt settles without erasing original");
  const reconEnd=(await read("/ledger/reconcile")).lines as Array<{accountId:number;deltaILS:number}>;
  check(reconStart.every(a=>reconEnd.some(b=>a.accountId===b.accountId&&Math.abs(a.deltaILS-b.deltaILS)<0.005)),"REC-INT-06 correction introduces no new cash or bank reconciliation difference");
  const repeatDirect=await req("POST","/rent-charges/generate",{contractId:directContract.id,upToDate:fx.today});
  check(repeatDirect.ok&&(await read("/rent-charges?contractId="+directContract.id))[0].allocatedILS===360,"REC-INT-05 generic FIFO cannot consume direct FX");

  // REC-INT-04: the instrument is ILS while the contract is USD.
  const [mixedTenant]=await db.insert(tenantsTable).values({name:"REC MIXED QA",phone:"0"}).returning();
  const [mixedUnit]=await db.insert(unitsTable).values({unitNumber:"REC-MIXED-"+Date.now(),floor:"1",area:"50",status:"occupied"}).returning();
  const [mixedContract]=await db.insert(contractsTable).values({contractNumber:"REC-MIXED-"+Date.now(),tenantId:mixedTenant.id,unitId:mixedUnit.id,startDate:fx.today,endDate:fxEnd.toISOString().slice(0,10),rentAmount:"100",rentAmountILS:"360",currency:"USD",exchangeRate:"3.6",rentBasis:"annual",paymentFrequency:"monthly",status:"active"}).returning();
  const mixedPath="/contracts/"+mixedContract.id+"/payment-plans";
  const mixedApproval=await req("POST",mixedPath+"/replace",{expectedRevision:0,rows:[{dueDate:fx.today,amount:"100"}]});
  if(!mixedApproval.ok)throw Error("REC mixed approval "+mixedApproval.status+" "+await mixedApproval.text());
  const mixedId=(await read(mixedPath)).activeInstallments[0].id;
  const [mixedV]=await db.insert(receiptVouchersTable).values({voucherNumber:"REC-MIXED-QA-"+Date.now(),date:fx.today,payerName:"QA",tenantId:mixedTenant.id,amount:"370",amountILS:"370",currency:"ILS",exchangeRate:"1",paymentMethod:"cheque",chequeNumber:"REC-MIXED-QA",bankName:"QA",chequeDate:fx.today,dueDate:fx.today}).returning();
  const [mixedC]=await db.insert(chequesTable).values({chequeNumber:"REC-MIXED-QA",type:"incoming",tenantId:mixedTenant.id,amount:"370",amountILS:"370",currency:"ILS",exchangeRate:"1",bankName:"QA",drawerName:"QA",chequeDate:fx.today,dueDate:fx.today,status:"pending",receiptVoucherId:mixedV.id}).returning();
  const mixBody={chequeId:mixedC.id,receiptVoucherId:mixedV.id,installmentId:mixedId,expectedActiveRevision:1,reason:"QA explicit agreed equivalent"};
  check((await req("POST",mixedPath+"/link-cheque",mixBody)).status===409,"REC-INT-04 mixed currency requires explicit agreed equivalent");
  const mixedLink=await req("POST",mixedPath+"/link-cheque",{...mixBody,agreedContractCents:10000});
  if(!mixedLink.ok)throw Error("REC mixed link "+mixedLink.status+" "+await mixedLink.text());
  check((await req("POST",mixedPath+"/link-cheque",{...mixBody,agreedContractCents:9900})).status===409,"REC-INT-04 cannot silently change agreed currency equivalent");
  const mixedGen=await req("POST","/rent-charges/generate",{contractId:mixedContract.id,upToDate:fx.today});
  if(!mixedGen.ok)throw Error("REC mixed generate "+mixedGen.status+" "+await mixedGen.text());
  const mixedBankStart=await fxBankBalance();
  await doEvent(mixedC,{...event(1,"presented"),eventDate:fx.today});
  await doEvent(mixedC,{...event(1,"cleared",fxBank.id,37100),eventDate:fx.today},409);
  await doEvent(mixedC,{...event(1,"cleared",fxBank.id,37000),eventDate:fx.today});
  const mixedSettlement=(await db.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,mixedV.id)))[0];
  check(mixedSettlement.contractCurrency==="USD"&&Number(mixedSettlement.appliedReceiptAmount)===370&&Number(mixedSettlement.settledContractAmount)===100&&Number(mixedSettlement.settlementILS)===360&&Number(mixedSettlement.bookedAppliedILS)===370,"REC-INT-04 mixed currency retains distinct instrument and contract amounts");
  check(await fxBankBalance()===mixedBankStart+370&&(await read("/account-statements?tenantId="+mixedTenant.id)).closingBalance===0,"REC-INT-04 mixed currency actual collection matches bank and receivable");
  await doEvent(mixedC,{...event(1,"returned"),eventDate:fx.today});
  check(await fxBankBalance()===mixedBankStart&&(await read("/account-statements?tenantId="+mixedTenant.id)).closingBalance===360,"REC-INT-04 mixed currency return reverses original settlement");

  // REC-INT-06: retirement releases only the reservation; replacement carries
  // its predecessor's explicit identity, not a reused cheque number.
  const beforeRetirement=await ledgerCount();
  await doEvent(mixedC,{...event(1,"retired",null),eventDate:fx.today});
  await doEvent(mixedC,{...event(1,"retired",null),eventDate:fx.today},200);
  await doEvent(mixedC,{...event(2,"requested",null),eventDate:fx.today},409);
  check(await ledgerCount()===beforeRetirement,"REC-INT-06 retirement preserves all prior journals without posting money");
  const [replacementV]=await db.insert(receiptVouchersTable).values({voucherNumber:"REC-REPLACE-QA-"+Date.now(),date:fx.today,payerName:"QA",tenantId:mixedTenant.id,amount:"100",amountILS:"365",currency:"USD",exchangeRate:"3.65",paymentMethod:"cheque",chequeNumber:"REC-REPLACE-QA",bankName:"QA",chequeDate:fx.today,dueDate:fx.today}).returning();
  const [replacementC]=await db.insert(chequesTable).values({chequeNumber:"REC-REPLACE-QA",type:"incoming",tenantId:mixedTenant.id,amount:"100",amountILS:"365",currency:"USD",exchangeRate:"3.65",bankName:"QA",drawerName:"QA",chequeDate:fx.today,dueDate:fx.today,status:"pending",receiptVoucherId:replacementV.id}).returning();
  const replacementBody={...mixBody,chequeId:replacementC.id,receiptVoucherId:replacementV.id,replacesChequeId:mixedC.id};
  const replacementLink=await req("POST",mixedPath+"/link-cheque",replacementBody);
  if(!replacementLink.ok)throw Error("REC replacement link "+replacementLink.status+" "+await replacementLink.text());
  check((await req("POST",mixedPath+"/link-cheque",replacementBody)).status===200,"REC-INT-06 duplicate replacement is idempotent");
  const replacementPlan=await read(mixedPath);
  check(replacementPlan.linkedCheques.some((c:{chequeId:number;replacesChequeId:number})=>c.chequeId===replacementC.id&&c.replacesChequeId===mixedC.id)&&replacementPlan.linkedCheques.some((c:{chequeId:number;chequeStatus:string})=>c.chequeId===mixedC.id&&c.chequeStatus==="cancelled"),"REC-INT-06 explicit predecessor preserved with original cheque and receipt");
  await doEvent(replacementC,{...event(1,"presented"),eventDate:fx.today});
  await doEvent(replacementC,{...event(1,"cleared",fxBank.id,36500),eventDate:fx.today});
  check(await fxBankBalance()===mixedBankStart+365&&(await read("/account-statements?tenantId="+mixedTenant.id)).closingBalance===0,"REC-INT-06 replacement settles original installment exactly once");
  // REC-INT-05: verified true ILS credit, explicitly applied to two issued
  // protected installments without posting a new receipt or money movement.
  const [creditTenant]=await db.insert(tenantsTable).values({name:"REC CREDIT QA",phone:"0"}).returning();
  const [creditUnit]=await db.insert(unitsTable).values({unitNumber:"REC-CREDIT-"+Date.now(),floor:"1",area:"50",status:"occupied"}).returning();
  const [creditContract]=await db.insert(contractsTable).values({contractNumber:"REC-CREDIT-"+Date.now(),tenantId:creditTenant.id,unitId:creditUnit.id,startDate:fxDay,endDate:fxEnd.toISOString().slice(0,10),rentAmount:"200",rentAmountILS:"200",currency:"ILS",exchangeRate:"1",rentBasis:"annual",paymentFrequency:"monthly",status:"active"}).returning();
  const creditPath="/contracts/"+creditContract.id+"/payment-plans";
  const creditApproval=await req("POST",creditPath+"/replace",{expectedRevision:0,rows:[{dueDate:fxDay,amount:"100"},{dueDate:fx.today,amount:"100"}]});
  if(!creditApproval.ok)throw Error("REC credit approval "+creditApproval.status+" "+await creditApproval.text());
  const creditRows=(await read(creditPath)).activeInstallments as Array<{id:number;dueDate:string}>;
  for(const row of creditRows){
    const label="REC-CREDIT-"+row.id;
    const [v]=await db.insert(receiptVouchersTable).values({voucherNumber:label,date:fxDay,payerName:"QA",tenantId:creditTenant.id,amount:"40",amountILS:"40",currency:"ILS",exchangeRate:"1",paymentMethod:"cheque",chequeNumber:label,bankName:"QA",chequeDate:fxDay,dueDate:row.dueDate}).returning();
    const [c]=await db.insert(chequesTable).values({chequeNumber:label,type:"incoming",tenantId:creditTenant.id,amount:"40",amountILS:"40",currency:"ILS",exchangeRate:"1",bankName:"QA",drawerName:"QA",chequeDate:fxDay,dueDate:row.dueDate,status:"pending",receiptVoucherId:v.id}).returning();
    const linked=await req("POST",creditPath+"/link-cheque",{chequeId:c.id,receiptVoucherId:v.id,installmentId:row.id,expectedActiveRevision:1,reason:"QA credit reservation"});
    if(!linked.ok)throw Error("REC credit link "+linked.status+" "+await linked.text());
  }
  const creditGen=await req("POST","/rent-charges/generate",{contractId:creditContract.id,upToDate:fx.today});
  if(!creditGen.ok)throw Error("REC credit generation "+creditGen.status+" "+await creditGen.text());
  const cr=await req("POST","/receipt-vouchers",{date:fx.today,payerName:"QA credit",tenantId:creditTenant.id,contractId:creditContract.id,amount:120,currency:"ILS",exchangeRate:1,amountILS:120,paymentMethod:"cash"});
  if(!cr.ok)throw Error("REC credit source "+cr.status+" "+await cr.text());
  const creditVoucher=(await cr.json() as {id:number}).id;
  const creditCash=Number((await read("/cash-fund")).balanceILS),creditLedger=await ledgerCount();
  const creditReview=await read(creditPath+"/credit-review");
  check(creditReview.candidates.some((c:{receiptVoucherId:number;availableCents:number;eligible:boolean})=>c.receiptVoucherId===creditVoucher&&c.eligible&&c.availableCents===12000),"REC-INT-05 verified true credit preview");
  const creditBody={receiptVoucherId:creditVoucher,installmentId:creditRows[0].id,expectedActiveRevision:1,expectedAvailableCents:12000,amountCents:6000,date:fx.today,requestKey:"credit-apply-one",reason:"QA reviewed credit"};
  check((await req("POST",creditPath+"/apply-credit",{...creditBody,amountCents:6100})).status===409,"REC-INT-05 credit respects reserved cheque amount");
  const crRace=await Promise.all([req("POST",creditPath+"/apply-credit",creditBody),req("POST",creditPath+"/apply-credit",creditBody)]);
  if(crRace.some(r=>!r.ok))throw Error("REC credit apply "+(await Promise.all(crRace.map(r=>r.text()))).join(" | "));
  check(crRace.map(r=>r.status).sort().join(",")==="200,201","REC-INT-05 credit application is idempotent");
  const afterCredit=await read(creditPath+"/credit-review");
  check(afterCredit.candidates.some((c:{receiptVoucherId:number;availableCents:number})=>c.receiptVoucherId===creditVoucher&&c.availableCents===6000),"REC-INT-05 genuine unused credit retained");
  const secondCredit=await req("POST",creditPath+"/apply-credit",{...creditBody,installmentId:creditRows[1].id,expectedAvailableCents:6000,requestKey:"credit-apply-two"});
  if(!secondCredit.ok)throw Error("REC second credit "+secondCredit.status+" "+await secondCredit.text());
  const creditCharges=await read("/rent-charges?contractId="+creditContract.id);
  check(creditCharges.length===2&&creditCharges.every((c:{allocatedILS:number})=>c.allocatedILS===60),"REC-INT-05 one existing receipt applies to two installments");
  check(await ledgerCount()===creditLedger&&Number((await read("/cash-fund")).balanceILS)===creditCash&&(await read("/account-statements?tenantId="+creditTenant.id)).closingBalance===80,"REC-INT-07 true credit application changes no money location or receivable ledger");
  check((await req("PATCH","/receipt-vouchers/"+creditVoucher,{notes:"blocked"})).status===409,"REC-INT-05 allocated credit source protected");

  const application=(await read(creditPath+"/credit-review")).applications.find((a:{receiptVoucherId:number;installmentId:number})=>a.receiptVoucherId===creditVoucher&&a.installmentId===creditRows[0].id);
  check(!!application,"REC-INT-05 released allocation has durable application identity");
  const releaseBody={receiptVoucherId:creditVoucher,applicationId:application.id,expectedActiveRevision:1,expectedAvailableCents:0,date:fx.today,requestKey:"credit-release-one",reason:"QA release original allocation"};
  const releaseRace=await Promise.all([req("POST",creditPath+"/release-credit",releaseBody),req("POST",creditPath+"/release-credit",releaseBody)]);
  if(releaseRace.some(r=>!r.ok))throw Error("REC credit release "+(await Promise.all(releaseRace.map(r=>r.text()))).join(" | "));
  check(releaseRace.map(r=>r.status).sort().join(",")==="200,201","REC-INT-05 release exactly once");
  check((await req("POST",creditPath+"/release-credit",{...releaseBody,requestKey:"different-release"})).status===409,"REC-INT-05 already released application cannot be consumed twice");
  const released=await read(creditPath+"/credit-review");
  check(released.candidates.some((r:{receiptVoucherId:number;availableCents:number})=>r.receiptVoucherId===creditVoucher&&r.availableCents===6000)&&!released.applications.some((r:{id:number})=>r.id===application.id),"REC-INT-05 release restores true credit and preserves original audit");
  const releasedCharges=await read("/rent-charges?contractId="+creditContract.id);
  check(releasedCharges.some((r:{allocatedILS:number})=>r.allocatedILS===0)&&releasedCharges.some((r:{allocatedILS:number})=>r.allocatedILS===60)&&await ledgerCount()===creditLedger&&Number((await read("/cash-fund")).balanceILS)===creditCash,"REC-INT-05 release only changes target allocation, no money movement");
  const reapplied=await req("POST",creditPath+"/apply-credit",{...creditBody,expectedAvailableCents:6000,requestKey:"credit-reapply"});
  if(!reapplied.ok)throw Error("REC credit reapply "+reapplied.status+" "+await reapplied.text());
  check((await read("/rent-charges?contractId="+creditContract.id)).every((r:{allocatedILS:number})=>r.allocatedILS===60)&&await ledgerCount()===creditLedger,"REC-INT-05 released credit can be explicitly reapplied");
  // Foreign existing credit: exact nominal consumption, actual booked cash
  // preserved, FX-only reclassification and dated reversal.
  const [foreignTenant]=await db.insert(tenantsTable).values({name:"REC FOREIGN CREDIT QA",phone:"0"}).returning();
  const [foreignUnit]=await db.insert(unitsTable).values({unitNumber:"REC-FC-"+Date.now(),floor:"1",area:"50",status:"occupied"}).returning();
  const [foreignContract]=await db.insert(contractsTable).values({contractNumber:"REC-FC-"+Date.now(),tenantId:foreignTenant.id,unitId:foreignUnit.id,startDate:fxDay,endDate:fxEnd.toISOString().slice(0,10),rentAmount:"200",rentAmountILS:"720",currency:"USD",exchangeRate:"3.6",rentBasis:"annual",paymentFrequency:"monthly",status:"active"}).returning();
  const foreignPath="/contracts/"+foreignContract.id+"/payment-plans";
  const fa=await req("POST",foreignPath+"/replace",{expectedRevision:0,rows:[{dueDate:fxDay,amount:"100"},{dueDate:fx.today,amount:"100"}]});
  if(!fa.ok)throw Error("REC foreign approval "+fa.status+" "+await fa.text());
  const foreignRows=(await read(foreignPath)).activeInstallments as Array<{id:number;dueDate:string}>;
  for(const row of foreignRows){
    const label="REC-FC-"+row.id;
    const [v]=await db.insert(receiptVouchersTable).values({voucherNumber:label,date:fxDay,payerName:"QA",tenantId:foreignTenant.id,amount:"40",amountILS:"144",currency:"USD",exchangeRate:"3.6",paymentMethod:"cheque",chequeNumber:label,bankName:"QA",chequeDate:fxDay,dueDate:row.dueDate}).returning();
    const [c]=await db.insert(chequesTable).values({chequeNumber:label,type:"incoming",tenantId:foreignTenant.id,amount:"40",amountILS:"144",currency:"USD",exchangeRate:"3.6",bankName:"QA",drawerName:"QA",chequeDate:fxDay,dueDate:row.dueDate,status:"pending",receiptVoucherId:v.id}).returning();
    const linked=await req("POST",foreignPath+"/link-cheque",{chequeId:c.id,receiptVoucherId:v.id,installmentId:row.id,expectedActiveRevision:1,reason:"QA foreign credit reservation"});
    if(!linked.ok)throw Error("REC foreign link "+linked.status+" "+await linked.text());
  }
  const fg=await req("POST","/rent-charges/generate",{contractId:foreignContract.id,upToDate:fx.today});
  if(!fg.ok)throw Error("REC foreign generation "+fg.status+" "+await fg.text());
  const fv=await req("POST","/receipt-vouchers",{date:fx.today,payerName:"QA foreign credit",tenantId:foreignTenant.id,contractId:foreignContract.id,amount:120,currency:"USD",exchangeRate:3.7,amountILS:444,paymentMethod:"cash"});
  if(!fv.ok)throw Error("REC foreign source "+fv.status+" "+await fv.text());
  const foreignVoucher=(await fv.json() as {id:number}).id;
  const foreignCash=Number((await read("/cash-fund")).balanceILS),foreignLedger=await ledgerCount();
  const foreignReview=await read(foreignPath+"/credit-review");
  check(foreignReview.candidates.some((v:{receiptVoucherId:number;availableCents:number;availableBookedCents:number})=>v.receiptVoucherId===foreignVoucher&&v.availableCents===12000&&v.availableBookedCents===44400),"REC-INT-04 foreign credit shows nominal and actual booked remainder");
  const foreignBody={receiptVoucherId:foreignVoucher,installmentId:foreignRows[0].id,expectedActiveRevision:1,expectedAvailableCents:12000,amountCents:6000,date:fx.today,requestKey:"foreign-credit-one",reason:"QA FX-only credit"};
  const foreignRace=await Promise.all([req("POST",foreignPath+"/apply-credit",foreignBody),req("POST",foreignPath+"/apply-credit",foreignBody)]);
  if(foreignRace.some(r=>!r.ok))throw Error("REC foreign apply "+(await Promise.all(foreignRace.map(r=>r.text()))).join(" | "));
  check(foreignRace.map(r=>r.status).sort().join(",")==="200,201","REC-INT-04 foreign credit idempotent");
  const ff=await req("POST",foreignPath+"/apply-credit",{...foreignBody,installmentId:foreignRows[1].id,expectedAvailableCents:6000,requestKey:"foreign-credit-two"});
  if(!ff.ok)throw Error("REC foreign second "+ff.status+" "+await ff.text());
  const foreignSettlement=(await db.select().from(receiptContractSettlementsTable).where(eq(receiptContractSettlementsTable.receiptVoucherId,foreignVoucher)))[0];
  check(Number(foreignSettlement.settledContractAmount)===120&&Number(foreignSettlement.bookedAppliedILS)===444&&Number(foreignSettlement.settlementILS)===432&&Number(foreignSettlement.unallocatedBookedILS)===0,"REC-INT-04 foreign existing credit separates historical cash from settlement");
  check(await ledgerCount()===foreignLedger+4&&Number((await read("/cash-fund")).balanceILS)===foreignCash&&(await read("/account-statements?tenantId="+foreignTenant.id)).closingBalance===288,"REC-INT-07 FX-only reclassification preserves cash, exact receivable");
  const foreignApplication=(await read(foreignPath+"/credit-review")).applications.find((a:{receiptVoucherId:number;installmentId:number})=>a.receiptVoucherId===foreignVoucher&&a.installmentId===foreignRows[0].id);
  const frBody={receiptVoucherId:foreignVoucher,applicationId:foreignApplication.id,expectedActiveRevision:1,expectedAvailableCents:0,date:fx.today,requestKey:"foreign-release-one",reason:"QA release FX credit"};
  const frRace=await Promise.all([req("POST",foreignPath+"/release-credit",frBody),req("POST",foreignPath+"/release-credit",frBody)]);
  if(frRace.some(r=>!r.ok))throw Error("REC foreign release "+(await Promise.all(frRace.map(r=>r.text()))).join(" | "));
  check(frRace.map(r=>r.status).sort().join(",")==="200,201","REC-INT-04 foreign release exactly once");
  const frReview=await read(foreignPath+"/credit-review");
  check(frReview.candidates.some((r:{receiptVoucherId:number;availableCents:number;availableBookedCents:number})=>r.receiptVoucherId===foreignVoucher&&r.availableCents===6000&&r.availableBookedCents===22200)&&await ledgerCount()===foreignLedger+6&&Number((await read("/cash-fund")).balanceILS)===foreignCash&&(await read("/account-statements?tenantId="+foreignTenant.id)).closingBalance===282,"REC-INT-04 FX release restores actual credit without refund");
  const foreignBalance=(await read("/contracts")).find((r:{id:number})=>r.id===foreignContract.id).contractualBalance;
  check(foreignBalance.remainingContractILS===288,"REC-INT-07 unallocated foreign credit valued at contractual rate, not actual FX");
  const frAgain=await req("POST",foreignPath+"/apply-credit",{...foreignBody,expectedAvailableCents:6000,requestKey:"foreign-credit-again"});
  if(!frAgain.ok)throw Error("REC foreign reapply "+frAgain.status+" "+await frAgain.text());
  check((await read("/rent-charges?contractId="+foreignContract.id)).every((r:{allocatedILS:number})=>r.allocatedILS===216)&&Number((await read("/cash-fund")).balanceILS)===foreignCash,"REC-INT-04 reapply foreign credit exactly");

  // Historical cleared cheque: use real legacy API collection, then adopt it
  // with explicit original bank evidence, without replaying actual collection.
  const [legacyTenant]=await db.insert(tenantsTable).values({name:"REC LEGACY CHEQUE QA",phone:"0"}).returning();
  const [legacyUnit]=await db.insert(unitsTable).values({unitNumber:"REC-LEG-"+Date.now(),floor:"1",area:"50",status:"occupied"}).returning();
  const [legacyContract]=await db.insert(contractsTable).values({contractNumber:"REC-LEG-"+Date.now(),tenantId:legacyTenant.id,unitId:legacyUnit.id,startDate:fxDay,endDate:fxEnd.toISOString().slice(0,10),rentAmount:"200",rentAmountILS:"720",currency:"USD",exchangeRate:"3.6",rentBasis:"annual",paymentFrequency:"monthly",status:"active"}).returning();
  const legacyPath="/contracts/"+legacyContract.id+"/payment-plans";
  const la=await req("POST",legacyPath+"/replace",{expectedRevision:0,rows:[{dueDate:fxDay,amount:"100"},{dueDate:fx.today,amount:"100"}]});
  if(!la.ok)throw Error("REC legacy approval "+la.status+" "+await la.text());
  const legacyRows=(await read(legacyPath)).activeInstallments;
  const legacyReceiptResponse=await req("POST","/receipt-vouchers",{date:fx.today,payerName:"QA legacy cheque",tenantId:legacyTenant.id,amount:100,currency:"USD",exchangeRate:3.7,amountILS:370,paymentMethod:"cheque",chequeNumber:"REC-LEGACY-QA",bankName:"QA",bankAccountId:fxBank.id,chequeDate:fxDay,dueDate:fx.today});
  if(!legacyReceiptResponse.ok)throw Error("REC legacy receipt "+legacyReceiptResponse.status+" "+await legacyReceiptResponse.text());
  const legacyVoucher=(await legacyReceiptResponse.json() as {id:number}).id;
  const [legacyCheque]=await db.select().from(chequesTable).where(eq(chequesTable.receiptVoucherId,legacyVoucher));
  const legacyClear=await req("PATCH","/cheques/"+legacyCheque.id,{status:"cleared",bankAccountId:fxBank.id});
  if(!legacyClear.ok)throw Error("REC legacy clear "+legacyClear.status+" "+await legacyClear.text());
  const historicalBank=await fxBankBalance(),historicalLedger=await ledgerCount();
  const historicalCash=await req("POST","/receipt-vouchers",{date:fxDay,payerName:"QA historical cash",tenantId:legacyTenant.id,amount:100,currency:"USD",exchangeRate:3.7,amountILS:370,paymentMethod:"cash"});
  if(!historicalCash.ok)throw Error("REC historical cash "+historicalCash.status+" "+await historicalCash.text());
  const historicalCashId=(await historicalCash.json() as {id:number}).id;
  const reserveBody={receiptVoucherId:historicalCashId,expectedAvailableCents:10000,date:fx.today,requestKey:"reserve-history-qa",reason:"QA reserve before issuance"};
  const reserved=await req("POST",legacyPath+"/reserve-credit",reserveBody);
  if(!reserved.ok)throw Error("REC historical reserve "+reserved.status+" "+await reserved.text());
  check((await req("POST",legacyPath+"/reserve-credit",reserveBody)).status===200,"REC-INT-05 historical credit reservation idempotent");
  const adoptionBody={chequeId:legacyCheque.id,receiptVoucherId:legacyVoucher,installmentId:legacyRows[1].id,expectedActiveRevision:1,bankAccountId:fxBank.id,actualBookedCents:37000,collectionDate:fx.today,reason:"QA verified original collection"};
  check((await req("POST",legacyPath+"/adopt-cleared/preview",{...adoptionBody,actualBookedCents:37100})).status===409,"REC-INT-03 wrong historical bank amount refused");
  const adoptionPreview=await req("POST",legacyPath+"/adopt-cleared/preview",adoptionBody);
  if(!adoptionPreview.ok)throw Error("REC legacy preview "+adoptionPreview.status+" "+await adoptionPreview.text());
  const adoption=(await adoptionPreview.json() as {reviewToken:string;willIssueCharge:boolean;fxCents:number;moneyLocationDeltaCents:number});
  check(adoption.willIssueCharge&&adoption.fxCents===1000&&adoption.moneyLocationDeltaCents===0&&await fxBankBalance()===historicalBank,"REC-INT-03 reviewed historical adoption previews exact charge/FX with no cash effect");
  const appliedLegacy=await req("POST",legacyPath+"/adopt-cleared/apply",{...adoptionBody,reviewToken:adoption.reviewToken});
  if(!appliedLegacy.ok)throw Error("REC legacy apply "+appliedLegacy.status+" "+await appliedLegacy.text());
  check((await req("POST",legacyPath+"/adopt-cleared/apply",{...adoptionBody,reviewToken:adoption.reviewToken})).status===200&&await fxBankBalance()===historicalBank,"REC-INT-03 historical cleared cheque adoption idempotent without replaying bank");
  const historicalIssued=await req("POST","/rent-charges/generate",{contractId:legacyContract.id,upToDate:fx.today});
  if(!historicalIssued.ok)throw Error("REC historical issue "+historicalIssued.status+" "+await historicalIssued.text());
  check((await read(legacyPath+"/credit-review")).candidates.some((r:{receiptVoucherId:number;availableCents:number})=>r.receiptVoucherId===historicalCashId&&r.availableCents===10000),"REC-INT-05 historical reservation prevents generic FIFO from consuming old cash");
  const histApply=await req("POST",legacyPath+"/apply-credit",{receiptVoucherId:historicalCashId,installmentId:legacyRows[0].id,expectedActiveRevision:1,expectedAvailableCents:10000,amountCents:10000,date:fx.today,requestKey:"hist-cash-apply",reason:"QA approved historical allocation"});
  if(!histApply.ok)throw Error("REC historical cash application "+histApply.status+" "+await histApply.text());
  check((await read("/account-statements?tenantId="+legacyTenant.id)).closingBalance===0&&await fxBankBalance()===historicalBank,"REC-INT-07 historical cash and cheque settle contract without duplicate collection");
  await doEvent(legacyCheque,{...event(1,"returned"),eventDate:fx.today});
  check(await fxBankBalance()===historicalBank-370&&(await read("/account-statements?tenantId="+legacyTenant.id)).closingBalance===360,"REC-INT-06 adopted legacy cheque return reverses original and FX exactly");
  await doEvent(legacyCheque,{...event(2,"requested",null),eventDate:fx.today});await doEvent(legacyCheque,{...event(2,"presented"),eventDate:fx.today});await doEvent(legacyCheque,{...event(2,"cleared",fxBank.id,37500),eventDate:fx.today});
  check(await fxBankBalance()===historicalBank+5&&(await read("/account-statements?tenantId="+legacyTenant.id)).closingBalance===0,"REC-INT-06 adopted historical cheque recollection preserves history and settles once");

  // Explicit CI-only integration: actual rebase SQL followed by real API
  // requests, against synthetic tenants only. No production manifest.
  if(process.env.REC_INT11_TEST==="1"){
   const script=readFileSync(new URL("../../../../scripts/rec-int-11-historical-schedules.sql",import.meta.url),"utf8");
   const [actor]=await db.select({id:usersTable.id}).from(usersTable).where(eq(usersTable.username,"probe"));
   const rebase=async(manifest:unknown)=>db.transaction(async tx=>{
    await tx.execute(sql.raw(script));
    return tx.execute(sql`select pg_temp.rec_int11_rebase(${JSON.stringify(manifest)}::jsonb,${actor.id})`);
   });
   const must=async<T=unknown>(method:string,path:string,body:unknown):Promise<T>=>{
    const r=await req(method,path,body);if(!r.ok)throw Error("REC11 "+method+" "+path+" "+r.status+" "+await r.text());return await r.json() as T;
   };
   const fixture=async(currency:"ILS"|"USD",amount:string,amountILS:string,tag:string)=>{
    const [t]=await db.insert(tenantsTable).values({name:"REC11 "+tag,phone:"0"}).returning();
    const [u]=await db.insert(unitsTable).values({unitNumber:"REC11-"+tag+"-"+Date.now(),floor:"1",area:"50",status:"occupied"}).returning();
    const [c]=await db.insert(contractsTable).values({contractNumber:"REC11-"+tag+"-"+Date.now(),tenantId:t.id,unitId:u.id,startDate:fxDay,endDate:fxEnd.toISOString().slice(0,10),rentAmount:amount,rentAmountILS:amountILS,currency,exchangeRate:currency==="ILS"?"1":"3.6",rentBasis:"annual",paymentFrequency:"monthly",paymentCount:1,status:"active"}).returning();
    await must("POST","/rent-charges/generate",{contractId:c.id,upToDate:fx.today});
    return {c,t,path:"/contracts/"+c.id+"/payment-plans"};
   };
   const moneyFingerprint=async()=>String((await db.execute(sql`select md5(coalesce(string_agg(to_jsonb(f)::text,'|' order by f.id),'')) hash from financial_movements f join accounts a on a.id=f.account_id where a.kind in ('cash','bank')`)).rows[0].hash);
   const ils=await fixture("ILS","200","200","EDITED");
   const ir=await must<{id:number}>("POST","/receipt-vouchers",{date:fxDay,payerName:"QA edited",tenantId:ils.t.id,contractId:ils.c.id,amount:180,amountILS:180,currency:"ILS",exchangeRate:1,paymentMethod:"cash"});
   await must("PATCH","/receipt-vouchers/"+ir.id,{amount:200,amountILS:200});
   const editedFingerprint=await moneyFingerprint();
   await rebase({contract_id:ils.c.id,currency:"ILS",total:200,total_ils:200,expected_revision:0,rows:[{due:fxDay,amount:200,receipt_id:ir.id}]});
   const ip=await read(ils.path),ic=await read(ils.path+"/credit-review");
   const ia=ic.applications.find((a:{receiptVoucherId:number})=>a.receiptVoucherId===ir.id);
   check(!!ia&&ic.creditBalances[ir.id]===0&&await moneyFingerprint()===editedFingerprint,"REC-INT-11 edited ILS history is auditable and money unchanged");
   if(!ia)throw Error("REC11 missing edited ILS application evidence");
   await must("POST",ils.path+"/release-credit",{receiptVoucherId:ir.id,applicationId:ia.id,expectedActiveRevision:1,expectedAvailableCents:0,date:fx.today,requestKey:"rec11-ils-release",reason:"QA release"});
   await must("POST",ils.path+"/apply-credit",{receiptVoucherId:ir.id,installmentId:ip.activeInstallments[0].id,expectedActiveRevision:1,expectedAvailableCents:20000,amountCents:20000,date:fx.today,requestKey:"rec11-ils-reapply",reason:"QA reapply"});
   check(await moneyFingerprint()===editedFingerprint&&(await read("/account-statements?tenantId="+ils.t.id)).closingBalance===0,"REC-INT-11 edited ILS release/reapply preserves original collection");

   const us=await fixture("USD","200","720","MIXED");
   const ur=await must<{id:number}>("POST","/receipt-vouchers",{date:fxDay,payerName:"QA cash USD",tenantId:us.t.id,contractId:us.c.id,amount:100,amountILS:370,currency:"USD",exchangeRate:3.7,paymentMethod:"cash"});
   const cr=await must<{id:number}>("POST","/receipt-vouchers",{date:fx.today,payerName:"QA cheque USD",tenantId:us.t.id,contractId:us.c.id,amount:50,amountILS:185,currency:"USD",exchangeRate:3.7,paymentMethod:"cheque",chequeNumber:"REC11-CLEARED",bankName:"QA",bankAccountId:fxBank.id,chequeDate:fxDay,dueDate:fx.today});
   const [cleared]=await db.select().from(chequesTable).where(eq(chequesTable.receiptVoucherId,cr.id));
   await must("PATCH","/cheques/"+cleared.id,{status:"cleared",bankAccountId:fxBank.id});
   const [pending]=await db.insert(chequesTable).values({chequeNumber:"REC11-PENDING",type:"incoming",tenantId:us.t.id,amount:"50",amountILS:"185",currency:"USD",exchangeRate:"3.7",bankName:"QA",drawerName:"QA",chequeDate:fxDay,dueDate:fx.today,status:"pending"}).returning();
   const before=await moneyFingerprint(),bankBefore=await fxBankBalance();
   await rebase({contract_id:us.c.id,currency:"USD",total:200,total_ils:720,expected_revision:0,rows:[{due:fxDay,amount:50,receipt_id:ur.id},{due:fxDay,amount:50,receipt_id:ur.id},{due:fx.today,amount:50,cheque_id:cleared.id,cheque_number:cleared.chequeNumber,cheque_due:fx.today,expected_status:"cleared"},{due:fx.today,amount:50,cheque_id:pending.id,cheque_number:pending.chequeNumber,cheque_due:fx.today,expected_status:"pending"}]});
   const up=await read(us.path),uc=await read(us.path+"/credit-review");
   check(up.activeInstallments.length===4&&up.linkedCheques.length===2&&up.linkReviewRequired===false&&uc.creditBalances[ur.id]===0&&await moneyFingerprint()===before&&(await read("/account-statements?tenantId="+us.t.id)).closingBalance===180,"REC-INT-11 full mixed rebase exact balance, links and recognition");
   const genCount=await ledgerCount();
   const generated=await must<unknown[]>("POST","/rent-charges/generate",{contractId:us.c.id,upToDate:fx.today});
   check(generated.length===0&&await ledgerCount()===genCount,"REC-INT-11 repeat generation issues no duplicate accrual");
   const ua=uc.applications.find((a:{receiptVoucherId:number})=>a.receiptVoucherId===ur.id);
   if(!ua)throw Error("REC11 missing historical foreign application");
   await must("POST",us.path+"/release-credit",{receiptVoucherId:ur.id,applicationId:ua.id,expectedActiveRevision:1,expectedAvailableCents:0,date:fx.today,requestKey:"rec11-us-release",reason:"QA release"});
   await must("POST",us.path+"/apply-credit",{receiptVoucherId:ur.id,installmentId:ua.installmentId,expectedActiveRevision:1,expectedAvailableCents:5000,amountCents:5000,date:fx.today,requestKey:"rec11-us-reapply",reason:"QA reapply"});
   check(await moneyFingerprint()===before&&(await read("/account-statements?tenantId="+us.t.id)).closingBalance===180,"REC-INT-11 historical FX release/reapply changes no money");
   await doEvent(cleared,{...event(1,"returned"),eventDate:fx.today});
   check(await fxBankBalance()===bankBefore-185&&(await read("/account-statements?tenantId="+us.t.id)).closingBalance===360,"REC-INT-11 rebased cleared cheque return reverses actual and FX");
   await doEvent(cleared,{...event(2,"requested",null),eventDate:fx.today});await doEvent(cleared,{...event(2,"presented"),eventDate:fx.today});await doEvent(cleared,{...event(2,"cleared",fxBank.id,18500),eventDate:fx.today});
   await doEvent(pending,{...event(1,"presented"),eventDate:fx.today});await doEvent(pending,{...event(1,"cleared",fxBank.id,18500),eventDate:fx.today});
   check(await fxBankBalance()===bankBefore+185&&(await read("/account-statements?tenantId="+us.t.id)).closingBalance===0,"REC-INT-11 rebased pending and returned cheques collect exactly once");
  }

  // REC-INT-02: carry a financially protected issued charge into a new
  // prospective revision without reassigning its original cheque identity.
  const [carryTenant]=await db.insert(tenantsTable).values({name:"REC CARRY QA",phone:"0"}).returning();
  const [carryUnit]=await db.insert(unitsTable).values({unitNumber:"REC-CARRY-"+Date.now(),floor:"1",area:"50",status:"occupied"}).returning();
  const [carryContract]=await db.insert(contractsTable).values({contractNumber:"REC-CARRY-"+Date.now(),tenantId:carryTenant.id,unitId:carryUnit.id,startDate:fx.today,endDate:fxEnd.toISOString().slice(0,10),rentAmount:"300",rentAmountILS:"300",currency:"ILS",exchangeRate:"1",rentBasis:"annual",paymentFrequency:"monthly",status:"active"}).returning();
  const carryPath="/contracts/"+carryContract.id+"/payment-plans";
  const later=(n:number)=>new Date(Date.parse(fx.today+"T00:00:00Z")+n*86400000).toISOString().slice(0,10);
  const carryApproval=await req("POST",carryPath+"/replace",{expectedRevision:0,rows:[{dueDate:fx.today,amount:"100"},{dueDate:later(30),amount:"100"},{dueDate:later(60),amount:"100"}]});
  if(!carryApproval.ok)throw Error("REC carry approval "+carryApproval.status+" "+await carryApproval.text());
  const carryId=(await read(carryPath)).activeInstallments[0].id;
  const [carryV]=await db.insert(receiptVouchersTable).values({voucherNumber:"REC-CARRY-QA-"+Date.now(),date:fx.today,payerName:"QA",tenantId:carryTenant.id,amount:"70",amountILS:"70",currency:"ILS",exchangeRate:"1",paymentMethod:"cheque",chequeNumber:"REC-CARRY-QA",bankName:"QA",chequeDate:fx.today,dueDate:fx.today}).returning();
  const [carryC]=await db.insert(chequesTable).values({chequeNumber:"REC-CARRY-QA",type:"incoming",tenantId:carryTenant.id,amount:"70",amountILS:"70",currency:"ILS",exchangeRate:"1",bankName:"QA",drawerName:"QA",chequeDate:fx.today,dueDate:fx.today,status:"pending",receiptVoucherId:carryV.id}).returning();
  const carryLink=await req("POST",carryPath+"/link-cheque",{chequeId:carryC.id,receiptVoucherId:carryV.id,installmentId:carryId,expectedActiveRevision:1,reason:"QA original identity"});
  if(!carryLink.ok)throw Error("REC carry link "+carryLink.status+" "+await carryLink.text());
  const unissued=(await read(carryPath+"/reschedule"));
  check(unissued.locked.length===1&&unissued.locked[0].carriedChargeId===null&&unissued.locked[0].carriedInstallmentId===carryId,"REC-INT-02 unissued protected identity frozen without accrual");
  const beforeCarry=await ledgerCount();
  const firstCarryBody={expectedRevision:1,reason:"QA unissued protected future tail",rows:[{dueDate:later(35),amount:"150"},{dueDate:later(65),amount:"50"}]};
  const firstCarryPreview=await req("POST",carryPath+"/reschedule/preview",firstCarryBody);
  if(!firstCarryPreview.ok)throw Error("REC unissued carry preview "+firstCarryPreview.status+" "+await firstCarryPreview.text());
  const firstCarryToken=(await firstCarryPreview.json() as {reviewToken:string}).reviewToken;
  const firstCarryApply=await req("POST",carryPath+"/reschedule/apply",{...firstCarryBody,reviewToken:firstCarryToken});
  if(!firstCarryApply.ok)throw Error("REC unissued carry apply "+firstCarryApply.status+" "+await firstCarryApply.text());
  const carriedUnissued=await read(carryPath);
  check(carriedUnissued.activeInstallments[0].id!==carryId&&carriedUnissued.linkedCheques[0].installmentId===carryId&&carriedUnissued.linkedCheques[0].activeInstallmentId===carriedUnissued.activeInstallments[0].id&&carriedUnissued.activeInstallments[0].issued===null&&await ledgerCount()===beforeCarry,"REC-INT-02 unissued carry creates no charge or ledger and preserves cheque");
  const cg=await req("POST","/rent-charges/generate",{contractId:carryContract.id,upToDate:fx.today});
  if(!cg.ok)throw Error("REC carry generation "+cg.status+" "+await cg.text());
  const originalCharge=(await cg.json() as Array<{id:number;paymentInstallmentId:number}>)[0];
  check(originalCharge.paymentInstallmentId===carryId,"REC-INT-02 issuance after revision uses immutable original identity");
  const carryCount=await ledgerCount();
  const rescheduleBody={expectedRevision:2,reason:"QA future tail only",rows:[{dueDate:later(40),amount:"125"},{dueDate:later(70),amount:"75"}]};
  const reviewCarry=await req("POST",carryPath+"/reschedule/preview",rescheduleBody);
  if(!reviewCarry.ok)throw Error("REC carry preview "+reviewCarry.status+" "+await reviewCarry.text());
  const carryToken=(await reviewCarry.json() as {reviewToken:string}).reviewToken;
  const applyCarry=await req("POST",carryPath+"/reschedule/apply",{...rescheduleBody,reviewToken:carryToken});
  if(!applyCarry.ok)throw Error("REC carry apply "+applyCarry.status+" "+await applyCarry.text());
  const newCarry=await read(carryPath),newCarryId=newCarry.activeInstallments[0].id;
  check(newCarryId!==carryId&&newCarry.linkedCheques[0].installmentId===carryId&&newCarry.linkedCheques[0].activeInstallmentId===newCarryId&&newCarry.activeInstallments[0].issued.id===originalCharge.id&&newCarry.linkReviewRequired===false,"REC-INT-02 active revision carries immutable original installment and charge identity");
  check(await ledgerCount()===carryCount,"REC-INT-02 prospective reschedule posts no money or accrual");
  await doEvent(carryC,{...event(1,"presented"),eventDate:fx.today});await doEvent(carryC,{...event(1,"cleared",fxBank.id,7000),eventDate:fx.today});
  const carryDirect=await req("POST",carryPath+"/collect-direct",{installmentId:newCarryId,expectedActiveRevision:3,date:fx.today,currency:"ILS",nominalCents:3000,bookedCents:3000,method:"cash",bankAccountId:null,requestKey:"carry-direct-qa",reason:"QA balance after revision"});
  if(!carryDirect.ok)throw Error("REC carry direct "+carryDirect.status+" "+await carryDirect.text());
  const carryCharges=await read("/rent-charges?contractId="+carryContract.id);
  check(carryCharges.length===1&&carryCharges[0].id===originalCharge.id&&carryCharges[0].allocatedILS===100,"REC-INT-05 original cheque and direct receipt settle original charge after revision");
  const carryRepeat=await req("POST","/rent-charges/generate",{contractId:carryContract.id,upToDate:fx.today});
  check(carryRepeat.ok&&(await carryRepeat.json() as unknown[]).length===0,"REC-INT-02 carried charge is not generated twice");

  const amendCarry={expectedRevision:3,effectiveDate:later(150),newEndDate:fxEnd.toISOString().slice(0,10),remainingAmount:"250",reason:"QA protected future economic amendment",rows:[{dueDate:later(155),amount:"125"},{dueDate:later(185),amount:"125"}]};
  const amendPreview=await req("POST",carryPath+"/amendment/preview",amendCarry);
  if(!amendPreview.ok)throw Error("REC protected amendment preview "+amendPreview.status+" "+await amendPreview.text());
  const amendToken=(await amendPreview.json() as {reviewToken:string}).reviewToken,amendCount=await ledgerCount();
  const amendApplied=await req("POST",carryPath+"/amendment/apply",{...amendCarry,reviewToken:amendToken});
  if(!amendApplied.ok)throw Error("REC protected amendment apply "+amendApplied.status+" "+await amendApplied.text());
  const afterAmendCarry=await read(carryPath);
  check(afterAmendCarry.activeInstallments[0].issued.id===originalCharge.id&&afterAmendCarry.linkedCheques[0].installmentId===carryId&&afterAmendCarry.linkReviewRequired===false&&await ledgerCount()===amendCount,"REC-INT-02 scoped economic amendment preserves issued charge, paid allocations and cheque identity");
    // CTR-06: paid-charge discount and addition, no fabricated cash effect.
  const target=firstRows.slice().sort((a,b)=>a.id-b.id)[0];
  const pay=await req("POST","/receipt-vouchers",{date:fx.today,payerName:"CTR06 QA",tenantId:planTenant.id,contractId:planContract.id,amount:target.amountILS,amountILS:target.amountILS,currency:"ILS",exchangeRate:1,paymentMethod:"cash"});
  if(!pay.ok)throw new Error("CTR06 receipt fixture "+pay.status+" "+await pay.text());
  const adjustmentPath="/rent-charges/"+target.id+"/adjustments";
  const currentCharge=async()=> (await read("/rent-charges?contractId="+planContract.id)).find((c:{id:number})=>c.id===target.id);
  const paidCharge=await currentCharge();
  check(paidCharge.allocatedILS===paidCharge.amountILS,"adjustment fixture charge fully paid");
  const beforeAdjustment=await read("/dashboard/summary");
  const beforeTenantStatement=await read("/account-statements?tenantId="+planTenant.id);
  const discount={requestKey:"qa-ctr06-discount-001",effectiveDate:fx.today,reason:"Agreed discount QA",deltaCents:-100000,expectedAmountCents:Math.round(paidCharge.amountILS*100),expectedAllocatedCents:Math.round(paidCharge.allocatedILS*100)};
  const d=await req("POST",adjustmentPath,discount);
  if(!d.ok)throw new Error("discount failed "+d.status+" "+await d.text());
  check((await req("POST",adjustmentPath,discount)).status===200,"same adjustment request cannot post twice");
  const discounted=await currentCharge();
  check(discounted.amountILS===paidCharge.amountILS-1000&&discounted.allocatedILS===discounted.amountILS,"paid discount releases excess allocation");
  const afterDiscount=await read("/dashboard/summary");
  check(afterDiscount.cashBalanceILS===beforeAdjustment.cashBalanceILS&&afterDiscount.monthlyReceiptsILS===beforeAdjustment.monthlyReceiptsILS&&afterDiscount.monthlyPaymentsILS===beforeAdjustment.monthlyPaymentsILS,"discount creates no cash movement");
  check(afterDiscount.totalReceivableILS===beforeAdjustment.totalReceivableILS-1000,"discount reduces receivables after FIFO reconciliation");
  check(afterDiscount.activeContractNetTotalILS===beforeAdjustment.activeContractNetTotalILS-1000&&afterDiscount.activeContractTotalILS===beforeAdjustment.activeContractTotalILS,"discount changes net not original contract value");
  const st=await read("/account-statements?tenantId="+planTenant.id);
  check(st.closingBalance===beforeTenantStatement.closingBalance-1000&&st.entries.some((e:{referenceType:string;credit:number})=>e.referenceType==="charge_adjustment"&&e.credit===1000),"discount appears as separate dated noncash entry");
  check((await read("/account-statements")).entries.every((e:{referenceType:string})=>e.referenceType!=="charge_adjustment"),"building cash statement excludes adjustments");
  check((await req("POST",adjustmentPath,{...discount,requestKey:"qa-ctr06-stale-0001"})).status===409,"stale financial preview rejected");
  const addition={...discount,requestKey:"qa-ctr06-addition-001",deltaCents:50000,reason:"Agreed addition QA",expectedAmountCents:Math.round(discounted.amountILS*100),expectedAllocatedCents:Math.round(discounted.allocatedILS*100)};
  const ad=await req("POST",adjustmentPath,addition);
  if(!ad.ok)throw new Error("addition failed "+ad.status+" "+await ad.text());
  check((await read(adjustmentPath)).length===2,"adjustment audit events retained");
  check((await read("/account-statements?tenantId="+planTenant.id)).closingBalance===beforeTenantStatement.closingBalance-500,"addition raises balance by exact amount");
  const finalAdjustment=await read("/dashboard/summary");
  check(finalAdjustment.totalReceivableILS===beforeAdjustment.totalReceivableILS-500&&finalAdjustment.activeContractNetTotalILS===beforeAdjustment.activeContractNetTotalILS-500,"net dashboard and receivables reflect both events");
  check(finalAdjustment.cashBalanceILS===beforeAdjustment.cashBalanceILS,"addition does not move cash");
  check((await req("PATCH","/rent-charges/"+target.id,{amountILS:1})).status===409,"protect adjustment history against legacy edit");
  check((await read("/reports/trial-balance?asOf=2097-04-10")).balanced===true,"adjustment journal remains balanced");

  const bankRes = await req("POST", "/bank-accounts", { bankName: "ACC03 test", accountNumber: "QA-" + Date.now(), accountName: "QA", currency: "ILS" });
  if (!bankRes.ok) throw new Error("bank fixture failed: " + bankRes.status);
  const bank = await bankRes.json() as { id: number };
  const accounts = await read("/ledger/accounts") as Array<{ id: number; kind: string; name: string }>;
  const cash = accounts.find(a => a.kind === "cash");
  const mirror = accounts.find(a => a.name === "ACC03 test — QA");
  const nonMoney = accounts.find(a => a.kind == null);
  if (!cash || !mirror || !nonMoney) throw new Error("missing transfer fixtures");
  const initial = Number((await read("/cash-fund")).balanceILS);
  const transferBody = { fromAccountId: cash.id, toAccountId: mirror.id, amountILS: 17.25, txnDate: fx.today };
  check((await req("POST", "/transfers", { ...transferBody, toAccountId: nonMoney.id })).status === 400, "reject non-money account");
  const transferRes = await req("POST", "/transfers", transferBody);
  if (transferRes.status !== 201) throw new Error("transfer fixture failed: " + transferRes.status);
  const transfer = await transferRes.json() as { id: number };
  const near = (a: number, b: number) => Math.abs(a - b) < 0.005;
  check(near(Number((await read("/cash-fund")).balanceILS), initial - 17.25), "cash projection after transfer");
  check(near(Number((await read("/bank-accounts/" + bank.id)).balanceILS), 17.25), "bank detail projection after transfer");
  const history = await read("/cash-fund/transactions") as Array<{ referenceType: string; referenceId: number; debit: number; balance: number }>;
  check(history.some(h => h.referenceType === "transfer" && h.referenceId === transfer.id && near(h.debit, 17.25)), "cash history contains transfer");
  check(near(history[history.length - 1]?.balance ?? 0, initial - 17.25), "cash history closing balance");
  const deletes = await Promise.all([req("DELETE", "/transfers/" + transfer.id), req("DELETE", "/transfers/" + transfer.id)]);
  check(deletes.map(d => d.status).sort().join(",") === "204,404", "concurrent deletion reverses once");
  check(near(Number((await read("/cash-fund")).balanceILS), initial), "cash restored after deletion");
  check(near(Number((await read("/bank-accounts/" + bank.id)).balanceILS), 0), "bank restored after deletion");

  // Voucher cancellation is a correction, not operational expense/income.
  const readCashHistory = async () => await read("/cash-fund/transactions") as Array<{referenceType:string;referenceId:number;credit:number;debit:number;balance:number}>;
  const sumCashHistory = (rows: Awaited<ReturnType<typeof readCashHistory>>) => [
    Math.round(rows.reduce((n,r)=>n+r.credit,0)*100),
    Math.round(rows.reduce((n,r)=>n+r.debit,0)*100),
  ];
  const cashBeforeCorrection = sumCashHistory(await readCashHistory());
  const beforeCorrectionBalance = Number((await read("/cash-fund")).balanceILS);
  const beforeCorrectionDashboard = await read("/dashboard/summary");
  const beforeCorrectionStatement = await read("/account-statements");
  const correctionReceipt = await req("POST","/receipt-vouchers",{date:fx.today,payerName:"QA correction receipt",amount:123.45,amountILS:123.45,currency:"ILS",exchangeRate:1,paymentMethod:"cash"});
  if(!correctionReceipt.ok) throw new Error("correction receipt "+correctionReceipt.status+" "+await correctionReceipt.text());
  const correctionReceiptId=(await correctionReceipt.json() as {id:number}).id;
  check((await req("PATCH","/receipt-vouchers/"+correctionReceiptId,{amount:78.90,amountILS:78.90})).ok,"correct erroneous receipt amount");
  const editedHistory=(await readCashHistory()).filter(r=>r.referenceType==="receipt_voucher"&&r.referenceId===correctionReceiptId);
  check(editedHistory.length===1&&near(editedHistory[0].credit,78.90)&&editedHistory[0].debit===0,"edited receipt shows only corrected amount in cash history");
  check((await req("DELETE","/receipt-vouchers/"+correctionReceiptId)).status===204,"void erroneous receipt");
  check(!(await readCashHistory()).some(r=>r.referenceType==="receipt_voucher"&&r.referenceId===correctionReceiptId),"voided receipt absent from operational cash history");
  check(JSON.stringify(sumCashHistory(await readCashHistory()))===JSON.stringify(cashBeforeCorrection),"voided receipt inflates neither receipts nor expenses");
  check(near(Number((await read("/cash-fund")).balanceILS),beforeCorrectionBalance),"voided receipt leaves cash balance unchanged");
  const afterCorrectionDashboard=await read("/dashboard/summary");
  check(afterCorrectionDashboard.monthlyReceiptsILS===beforeCorrectionDashboard.monthlyReceiptsILS&&afterCorrectionDashboard.monthlyPaymentsILS===beforeCorrectionDashboard.monthlyPaymentsILS,"voided receipt leaves monthly totals unchanged");
  const afterCorrectionStatement=await read("/account-statements");
  check(afterCorrectionStatement.totalDebit===beforeCorrectionStatement.totalDebit&&afterCorrectionStatement.totalCredit===beforeCorrectionStatement.totalCredit&&afterCorrectionStatement.closingBalance===beforeCorrectionStatement.closingBalance,"voided receipt leaves building statement unchanged");
  const operationalLedger=await read("/reports/account-ledger?accountId="+cash.id);
  check(!operationalLedger.entries.some((e:{sourceType:string;sourceId:number})=>e.sourceType==="receipt"&&e.sourceId===correctionReceiptId),"voided receipt omitted from operational account ledger");
  const raw=await db.select().from(financialMovementsTable).where(and(eq(financialMovementsTable.sourceType,"receipt"),eq(financialMovementsTable.sourceId,correctionReceiptId)));
  check(raw.length===8&&raw.filter(m=>m.reversesId!=null).length===4,"original and reversal journal legs retained for audit");
  check((await read("/reports/trial-balance")).balanced===true,"voucher correction preserves trial balance");

  // ACC-04: isolated HTTP regressions; intentionally far-future fixture dates.
  for (const url of ["/reports/trial-balance?asOf=2026-02-30", "/reports/balance-sheet?asOf=bad", "/reports/income-statement?from=2027-02-01&to=2027-01-01"]) {
    check((await req("GET", url)).status === 400, "invalid report dates rejected: " + url);
  }
  for (const query of ["tenantId=0", "tenantId=1x", "contractId=-1", "from=2026-02-30", "from=2027-03-01&to=2027-02-01"]) {
    check((await req("GET", "/account-statements?" + query)).status === 400, "statement rejects " + query);
  }
  check((await req("GET", "/reports/aging?asOf=1901-01-31")).status === 422, "historical FIFO evidence unavailable");
  const beforeCheque = await assertDashboardTotals();
  const checkVoucher = await req("POST", "/receipt-vouchers", {
    date: "2097-01-10", tenantId: fx.tenantId, payerName: "ACC04 QA", amount: 43.21,
    currency: "ILS", exchangeRate: 1, amountILS: 43.21, paymentMethod: "cheque", chequeNumber: "ACC04-Q", bankName: "QA",
    chequeDate: "2097-01-10", dueDate: "2097-02-01",
  });
  if (!checkVoucher.ok) throw new Error("cheque receipt fixture: " + checkVoucher.status);
  const voucherId = (await checkVoucher.json() as { id: number }).id;
  const linked = (await read("/cheques") as Array<{ id: number; receiptVoucherId?: number }>).find(c => c.receiptVoucherId === voucherId);
  if (!linked) throw new Error("linked cheque missing");
  const afterIssue = await assertDashboardTotals();
  check(near(afterIssue.pendingIncomingChequesILS, beforeCheque.pendingIncomingChequesILS + 43.21), "issuing incoming cheque increases outstanding dashboard amount");
  check((await req("PATCH", "/cheques/" + linked.id, { status: "cleared", bankAccountId: bank.id })).ok, "cheque cleared");
  const afterClear = await assertDashboardTotals();
  check(near(afterClear.pendingIncomingChequesILS, beforeCheque.pendingIncomingChequesILS), "clearing incoming cheque removes it from outstanding dashboard amount");
  check(afterClear.activeContractTotalILS === beforeCheque.activeContractTotalILS, "clearing cheque leaves full contract value unchanged");

  const chequeRows = async (to: string) => (await read("/account-statements?tenantId=" + fx.tenantId + "&to=" + to)).entries
    .filter((e: {referenceType: string; referenceId: number}) => e.referenceType === "receipt_voucher" && e.referenceId === voucherId);
  check((await chequeRows("2097-01-31")).every((e: {credit: number}) => e.credit === 0), "January excludes February cheque collection");
  const settled = await chequeRows("2097-02-01");
  check(settled.length === 1 && settled[0].date === "2097-02-01" && settled[0].credit === 43.21, "cheque matches ledger posting date and amount");
  const periodBody = { label: "ACC04 QA", startDate: "2098-01-01", endDate: "2098-01-31" };
  const creates = await Promise.all([req("POST", "/financial-periods", periodBody), req("POST", "/financial-periods", { ...periodBody, label: "ACC04 overlap" })]);
  check(creates.map(v => v.status).sort().join(",") === "201,409", "concurrent overlapping periods rejected");
  const createdPeriod = creates.find(v => v.status === 201);
  if (!createdPeriod) throw new Error("period fixture missing");
  const period = await createdPeriod.json() as { id: number };
  const path = "/financial-periods/" + period.id;
  const closes = await Promise.all([req("POST", path + "/close"), req("POST", path + "/close")]);
  check(closes.every(v => v.status === 200), "concurrent close idempotent");
  check((await req("POST", "/transfers", { ...transferBody, txnDate: "2098-01-10" })).status === 409, "closed period rejects posting");
  check((await read("/reports/trial-balance?asOf=2098-01-31")).balanced === true, "trial balance after close");
  const next = await req("POST", "/financial-periods", { label: "ACC04 March", startDate: "2098-03-01", endDate: "2098-03-31" });
  if (next.status !== 201) throw new Error("later period fixture: " + next.status);
  const nextPath = "/financial-periods/" + (await next.json() as { id: number }).id;
  check((await req("POST", nextPath + "/close")).ok, "later cumulative close");
  check((await req("POST", path + "/reopen")).status === 409, "later close protects earlier period");
  const cashBeforeRefusal = Number((await read("/cash-fund")).balanceILS);
  check((await req("POST", "/transfers", { ...transferBody, txnDate: "2098-02-01" })).status === 409, "later close protects uncovered February gap");
  check(Number((await read("/cash-fund")).balanceILS) === cashBeforeRefusal, "rejected posting preserves cash");
  check((await req("POST", nextPath + "/reopen")).ok, "newest period can reopen first");
  const reopens = await Promise.all([req("POST", path + "/reopen"), req("POST", path + "/reopen")]);
  check(reopens.every(v => v.status === 200), "concurrent reopen idempotent");
  check((await read("/reports/trial-balance?asOf=2098-01-31")).balanced === true, "trial balance after reopen");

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
