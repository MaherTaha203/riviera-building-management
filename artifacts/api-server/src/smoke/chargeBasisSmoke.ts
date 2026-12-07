// ---------------------------------------------------------------------------
// Charge-basis smoke. Regression guard for the three behaviours added with
// `rent_basis`, against a live Postgres:
//
//   1. rent_basis = 'annual' — the recorded amount is the WHOLE term's rent and
//      the generator divides it over the term's periods, the last period
//      absorbing the rounding remainder so Σ periods = the recorded amount
//      exactly. This is the shape that produced the live incident: a contract
//      whose annual rent was entered as the monthly figure accrued a year's
//      rent every month.
//   2. a period whose charge was CANCELLED can be generated again (the unique
//      index over (contract, period, kind) is partial — cancelled rows no
//      longer reserve their period for ever).
//   3. period amounts do not depend on when generation runs: generating up to
//      month 3 gives the same per-period figures as generating the whole term.
//
//   DATABASE_URL=… tsx src/smoke/chargeBasisSmoke.ts
// ---------------------------------------------------------------------------
import { db, pool, usersTable, tenantsTable, unitsTable, contractsTable, rentChargesTable } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import { contractChargeSchedule, generateChargesForContract, tenantAmountDueILS } from "../lib/receivables";
import { equalPaymentDraft, validatePaymentPlan, paymentAmountCents, convertPaymentPlanToILS, matchPaymentRecognition } from "../lib/paymentPlan";

let failures = 0;
const ok = (label: string, actual: number, expected: number) => {
  const good = Math.abs(actual - expected) < 0.005;
  console.log(`  ${good ? "✓" : "✗"} ${label}: ${actual} (expect ${expected})`);
  if (!good) failures++;
};
const chk = (label: string, good: boolean) => {
  console.log(`  ${good ? "✓" : "✗"} ${label}`);
  if (!good) failures++;
};

const suffix = Date.now().toString(36);

async function makeContract(opts: {
  tag: string; rentAmountILS: string; paymentFrequency: string; rentBasis: string;
  startDate: string; endDate: string;
}) {
  const [t] = await db.insert(tenantsTable).values({ name: `basis-${opts.tag}-${suffix}`, phone: "0" }).returning();
  const [u] = await db.insert(unitsTable).values({
    unitNumber: `BASIS-${opts.tag}-${suffix}`, type: "apartment", area: "100", floor: "1", status: "occupied",
  } as typeof unitsTable.$inferInsert).returning();
  const [c] = await db.insert(contractsTable).values({
    contractNumber: `BASIS-C-${opts.tag}-${suffix}`, tenantId: t.id, unitId: u.id,
    startDate: opts.startDate, endDate: opts.endDate,
    rentAmount: opts.rentAmountILS, currency: "ILS", exchangeRate: "1", rentAmountILS: opts.rentAmountILS,
    paymentFrequency: opts.paymentFrequency, rentBasis: opts.rentBasis, status: "active",
  }).returning();
  return { tenant: t, contract: c };
}

async function main() {
  await db.execute(sql`insert into users (id,username,password_hash,name,role) values (1,'basis','x','Smoke','admin') on conflict (id) do nothing`);
  console.log("charge-basis smoke\n");

  // CTR-04: independent contractual payment dates and exact-cent validation.
  const agreement = { total: "268000", startDate: "2026-04-11", endDate: "2027-04-10" };
  const manual = [
    { dueDate: "2026-04-11", amount: "50000" },
    { dueDate: "2026-07-01", amount: "60000" },
    { dueDate: "2026-10-15", amount: "58000" },
    { dueDate: "2027-04-10", amount: "100000" },
  ];
  const plan = validatePaymentPlan({ ...agreement, rows: manual, requireComplete: true });
  chk("manual unequal cross-year plan matches contract exactly", plan.complete && plan.scheduledCents === 26800000);
  ok("manual partial draft reports the missing amount", validatePaymentPlan({ ...agreement, rows: manual.slice(0, 3) }).differenceCents, 10000000);
  const sameDate = validatePaymentPlan({ ...agreement, rows: [{ dueDate: agreement.startDate, amount: "100000" }, { dueDate: agreement.startDate, amount: "168000" }], requireComplete: true });
  chk("same-day instalments remain independent", sameDate.rows.length === 2);
  const equal = equalPaymentDraft("268000", ["2026-04-11", "2026-05-11", "2026-06-11", "2026-07-11", "2026-08-11", "2026-09-11", "2026-10-11", "2026-11-11", "2026-12-11", "2027-01-11", "2027-02-11", "2027-03-11"]);
  chk("optional equal draft absorbs cents on last instalment", equal[0]?.amount === "22333.33" && equal[11]?.amount === "22333.37");
  chk("optional equal draft matches full agreement", validatePaymentPlan({ ...agreement, rows: equal, requireComplete: true }).complete);
  const rejects = (fn: () => unknown) => { try { fn(); return false; } catch { return true; } };
  chk("reject incomplete approved schedule", rejects(() => validatePaymentPlan({ ...agreement, rows: manual.slice(0, 3), requireComplete: true })));
  chk("reject over-scheduled approval", rejects(() => validatePaymentPlan({ ...agreement, rows: [...manual, { dueDate: agreement.endDate, amount: "1" }], requireComplete: true })));
  for (const amount of ["-1", "0.001", "NaN", "Infinity", "1000000000000"]) {
    chk("reject invalid amount " + amount, rejects(() => paymentAmountCents(amount)));
  }
  for (const dueDate of ["2026-02-30", "2026-04-10", "2027-04-11"]) {
    chk("reject invalid or out-of-term date " + dueDate, rejects(() => validatePaymentPlan({ ...agreement, rows: [{ dueDate, amount: "1" }] })));
  }
  chk("reject zero instalment", rejects(() => validatePaymentPlan({ ...agreement, rows: [{ dueDate: agreement.startDate, amount: "0" }] })));
  chk("single instalment permitted", validatePaymentPlan({ ...agreement, rows: [{ dueDate: agreement.endDate, amount: agreement.total }], requireComplete: true }).complete);

  // CTR-05 foundation: foreign currency and independent dates.
  const converted = convertPaymentPlanToILS(plan, "938000.01");
  ok("converted instalments preserve the booked ILS total", converted.reduce((n,p)=>n+p.amountILSCents,0), 93800001);
  chk("each converted installment stays positive", converted.every(p=>p.amountILSCents>0));
  chk("reject incomplete plan conversion", rejects(()=>convertPaymentPlanToILS(validatePaymentPlan({...agreement,rows:manual.slice(0,2)}),"938000.01")));
  const recognition = [
    {periodStart:"2026-12-01",periodEnd:"2026-12-31",amountILSCents:400000},
    {periodStart:"2027-01-01",periodEnd:"2027-01-31",amountILSCents:400000},
  ];
  const installments = [
    {id:101,dueDate:"2026-12-15",amountILSCents:100000},
    {id:102,dueDate:"2026-12-15",amountILSCents:200000},
    {id:103,dueDate:"2027-01-15",amountILSCents:500000},
  ];
  const slices = matchPaymentRecognition(recognition,installments);
  ok("crosswalk keeps total",slices.reduce((n,p)=>n+p.amountILSCents,0),800000);
  for (const period of recognition) {
    ok("crosswalk preserves recognition " + period.periodStart,slices.filter(s=>s.periodStart===period.periodStart).reduce((n,s)=>n+s.amountILSCents,0),period.amountILSCents);
  }
  for (const installment of installments) {
    ok("crosswalk preserves independently identified payment " + installment.id,slices.filter(s=>s.installmentId===installment.id).reduce((n,s)=>n+s.amountILSCents,0),installment.amountILSCents);
  }
  const deferred = matchPaymentRecognition(recognition, installments.map(p=>({...p,dueDate:"2027-02-01"})));
  chk("deferral leaves recognition period totals unchanged", recognition.every(p=>deferred.filter(s=>s.periodStart===p.periodStart).reduce((n,s)=>n+s.amountILSCents,0)===p.amountILSCents));
  chk("reject unmatched totals",rejects(()=>matchPaymentRecognition(recognition,installments.slice(0,2))));
  chk("reject repeated installment identity",rejects(()=>matchPaymentRecognition(recognition,installments.map(p=>({...p,id:101})))));

  // --- 1. annual basis divides over the term, remainder on the last period ---
  // 20,000 over 12 monthly periods = 1666.666…; floor to 1666.66 for the first
  // eleven, and the twelfth carries 20000 − 11×1666.66 = 1666.74.
  const annual = await makeContract({
    tag: "annual", rentAmountILS: "20000", paymentFrequency: "monthly", rentBasis: "annual",
    startDate: "2026-01-01", endDate: "2026-12-31",
  });
  const sched = contractChargeSchedule(annual.contract, "2026-12-31");
  ok("annual contract enumerates 12 monthly periods", sched.length, 12);
  ok("first period is the floored share", sched[0].amountILS, 1666.66);
  ok("last period absorbs the remainder", sched[11].amountILS, 1666.74);
  ok("Σ periods is exactly the recorded amount", Math.round(sched.reduce((s, p) => s + p.amountILS, 0) * 100) / 100, 20000);

  // --- 3. the division does not depend on when generation runs ---------------
  const partial = contractChargeSchedule(annual.contract, "2026-03-15");
  ok("generating up to March yields 3 periods", partial.length, 3);
  chk("…with the same per-period amount as the full term", partial.every((p, i) => Math.abs(p.amountILS - sched[i].amountILS) < 0.005));

  const genMar = await db.transaction((tx) => generateChargesForContract(tx, annual.contract, "2026-03-15", 1));
  ok("3 charges created up to March", genMar.length, 3);
  ok("tenant owes only the three elapsed periods", await tenantAmountDueILS(db, annual.tenant.id), 4999.98);

  const genAll = await db.transaction((tx) => generateChargesForContract(tx, annual.contract, "2026-12-31", 1));
  ok("the remaining 9 periods generate without duplicating", genAll.length, 9);
  ok("tenant owes the whole recorded annual rent, no more", await tenantAmountDueILS(db, annual.tenant.id), 20000);

  // --- per_period basis is unchanged: the amount is per period ---------------
  const perPeriod = await makeContract({
    tag: "perperiod", rentAmountILS: "1700", paymentFrequency: "monthly", rentBasis: "per_period",
    startDate: "2026-01-01", endDate: "2026-12-31",
  });
  const pp = await db.transaction((tx) => generateChargesForContract(tx, perPeriod.contract, "2026-03-15", 1));
  ok("per_period contract charges the full amount each period", pp.length, 3);
  ok("per_period tenant owes 3 × 1700", await tenantAmountDueILS(db, perPeriod.tenant.id), 5100);

  // --- 2. a cancelled period can be generated again -------------------------
  const first = pp.find((c) => c.periodStart === "2026-01-01");
  chk("the January charge exists to cancel", !!first);
  await db.update(rentChargesTable).set({ status: "cancelled" }).where(eq(rentChargesTable.id, first!.id));
  ok("cancelling January drops the tenant's due by 1700", await tenantAmountDueILS(db, perPeriod.tenant.id), 3400);

  const regen = await db.transaction((tx) => generateChargesForContract(tx, perPeriod.contract, "2026-03-15", 1));
  ok("January regenerates after being cancelled", regen.length, 1);
  chk("…for the same period", regen[0]?.periodStart === "2026-01-01");
  ok("tenant is back to 3 × 1700", await tenantAmountDueILS(db, perPeriod.tenant.id), 5100);

  const [live] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(rentChargesTable)
    .where(and(eq(rentChargesTable.contractId, perPeriod.contract.id), eq(rentChargesTable.periodStart, "2026-01-01")));
  ok("the cancelled row is kept alongside the new one (audit trail)", Number(live.n), 2);

  // Cross-year range: choose a subset without changing the full contract schedule.
  const cross = await makeContract({
    tag: "crossyear", rentAmountILS: "20000", paymentFrequency: "monthly", rentBasis: "annual",
    startDate: "2026-06-01", endDate: "2027-05-29",
  });
  const crossSchedule = contractChargeSchedule(cross.contract, cross.contract.endDate);
  ok("cross-year contract has 12 periods", crossSchedule.length, 12);
  chk("last period ends on the contract end, not December 31", crossSchedule[11]?.periodEnd === "2027-05-29");
  const future = await db.transaction(tx => generateChargesForContract(tx, cross.contract, "2027-05-29", 1, "2027-01-01"));
  ok("manual range creates only five 2027 periods", future.length, 5);
  chk("manual range preserves full-term amounts and boundaries", future.every(row => {
    const expected = crossSchedule.find(p => p.periodStart === row.periodStart);
    return expected != null && expected.periodEnd === row.periodEnd && expected.amountILS === Number(row.amountILS);
  }));
  const rest = await db.transaction(tx => generateChargesForContract(tx, cross.contract, cross.contract.endDate, 1));
  ok("full-term generation fills only the seven missing periods", rest.length, 7);
  ok("cross-year total remains exactly 20000", await tenantAmountDueILS(db, cross.tenant.id), 20000);
  const repeat = await db.transaction(tx => generateChargesForContract(tx, cross.contract, cross.contract.endDate, 1));
  ok("repeat full-term generation creates no duplicates", repeat.length, 0);

  console.log(failures === 0 ? "\n✓ charge-basis smoke passed" : `\n✗ charge-basis smoke failed (${failures})`);
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error("smoke crashed:", e);
  try { await pool.end(); } catch { /* ignore */ }
  process.exit(1);
});
