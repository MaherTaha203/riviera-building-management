// ---------------------------------------------------------------------------
// Receivables service (Phase 1, slice 10). Rent charges are ACCRUALS — what a
// tenant owes per rent period — tracked in rent_charges (not the cash/bank
// ledger, which stays money-only). A tenant receipt is applied to open charges
// FIFO (oldest first, freeze D2); the remainder is an unallocated credit.
//
//   tenant amount due = Σ (amount − allocated) over their non-cancelled charges
// ---------------------------------------------------------------------------
import { db, rentChargesTable, receiptAllocationsTable, receiptVouchersTable, chequesTable, contractPaymentPlansTable, contractPaymentInstallmentsTable, installmentChequeLinksTable, receiptContractSettlementsTable } from "@workspace/db";
import { and, eq, lte, ne, sql, asc, inArray } from "drizzle-orm";
import { readContractInstallmentChequeLinks, hasUnresolvedInstallmentLinks } from "./paymentPlanLinks";

import { validatePaymentPlan, convertPaymentPlanToILS, matchPaymentRecognition, paymentAmountCents, type RecognitionPeriod } from "./paymentPlan";

type Exec = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

const round2 = (n: number) => Math.round(n * 100) / 100;

// Advisory-lock namespace for serializing every operation that can mutate a
// tenant's open rent-charge allocations (a cash/bank receipt's immediate FIFO
// apply, a cheque clearing/bouncing, and rent-charge generation's leftover-
// credit reconciliation). Without this, two concurrent requests for the SAME
// tenant (e.g. a double-click, or two staff racing from different devices)
// could both read the same open charge / unallocated credit and double-apply
// it. Distinct from the RV/PV/CTR sequence locks in lib/vouchers.ts
// (1_101_001..003). Two-key form scopes the lock to one tenant at a time
// instead of serializing every tenant in the system.
const LOCK_TENANT_RECEIVABLES_NS = 1_101_004;

/** Serialize receivable-affecting writes for one tenant within the caller's transaction. */
export async function lockTenantReceivables(tx: Exec, tenantId: number): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_TENANT_RECEIVABLES_NS}, ${tenantId})`);
}

const FREQ_MONTHS: Record<string, number> = { monthly: 1, quarterly: 3, annually: 12 };

/** Add n months to a YYYY-MM-DD date (UTC), returning YYYY-MM-DD. */
export function addMonths(dateStr: string, n: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  base.setUTCMonth(base.getUTCMonth() + n);
  return base.toISOString().slice(0, 10);
}

/** Add n days to a YYYY-MM-DD date (UTC), returning YYYY-MM-DD. */
export function addDays(dateStr: string, n: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  base.setUTCDate(base.getUTCDate() + n);
  return base.toISOString().slice(0, 10);
}

interface ContractLike {
  id: number;
  tenantId: number;
  startDate: string;
  endDate: string;
  rentAmountILS: string | number;
  paymentFrequency: string;
  paymentCount?: number | null;
  /** 'per_period' (default) | 'annual' — see contractChargeSchedule. */
  rentBasis?: string | null;
  status?: string;
}

/** The shape the schedule needs: no id, so it can be computed for an unsaved contract. */
export type ScheduleInput = Pick<
  ContractLike,
  "startDate" | "endDate" | "rentAmountILS" | "paymentFrequency" | "paymentCount" | "rentBasis"
>;

export interface ChargePeriod {
  periodStart: string;
  periodEnd: string;
  /** What this period costs, already resolved from the contract's rent basis. */
  amountILS: number;
}

/**
 * The payment periods of a contract from its start up to `upToDate`, never past
 * the contract end or its paymentCount. Pure — reads nothing and writes
 * nothing.
 *
 * Factored out so that generation and the "this contract has un-accrued
 * periods" warning share one definition of what a period is. Had they each
 * carried their own copy, the warning could disagree with the generator and
 * either nag about periods generation would never create or stay silent about
 * ones it would.
 */
export function enumerateChargePeriods(
  contract: Pick<ContractLike, "startDate" | "endDate" | "paymentFrequency" | "paymentCount">,
  upToDate: string,
): Array<{ periodStart: string; periodEnd: string }> {
  const freqMonths = FREQ_MONTHS[contract.paymentFrequency] ?? 1;
  const maxCount = contract.paymentCount ?? Number.POSITIVE_INFINITY;
  const periods: Array<{ periodStart: string; periodEnd: string }> = [];

  let periodStart = contract.startDate;
  let count = 0;
  while (periodStart <= upToDate && periodStart <= contract.endDate && count < maxCount) {
    const nextStart = addMonths(periodStart, freqMonths);
    let periodEnd = addDays(nextStart, -1);
    if (periodEnd > contract.endDate) periodEnd = contract.endDate;
    periods.push({ periodStart, periodEnd });
    periodStart = nextStart;
    count++;
  }
  return periods;
}

/**
 * The contract's charge schedule up to `upToDate`: every payment period with
 * the amount that period costs. THE one definition of what a tenant is charged,
 * shared by generation, the un-accrued warning and the over-accrual warning, so
 * none of them can disagree about what a period should cost.
 *
 * The amount depends on what the contract's recorded rent MEANS (rent_basis):
 *
 *   'per_period' — it is the rent for one period: every period costs it.
 *   'annual'     — it is the rent for the whole contract term: divide it across
 *                  the term's payment periods. A one-year monthly contract of
 *                  61,200 charges 5,100 a month; the same amount quarterly
 *                  charges 15,300; a six-month monthly contract divides by 6.
 *
 * Division is over the periods of the FULL term, never over the slice up to
 * `upToDate` — otherwise the amount of a period would depend on the day it
 * happened to be generated, and generating month by month would charge the
 * whole year's rent every month. The remainder of an amount that does not
 * divide evenly lands on the last period of the term, so the periods always
 * sum to exactly the recorded amount instead of losing agorot to rounding.
 *
 * Pure: reads nothing, writes nothing, needs no contract id.
 */
export function contractChargeSchedule(contract: ScheduleInput, upToDate: string): ChargePeriod[] {
  // Enumerate the full term, so period amounts never depend on `upToDate`.
  const term = enumerateChargePeriods(contract, contract.endDate);
  const total = round2(Number(contract.rentAmountILS));
  const n = term.length;

  let amountOf: (index: number) => number;
  if (contract.rentBasis === "annual" && n > 0) {
    // Floor the even share so the last period absorbs the remainder rather
    // than the total overshooting.
    const share = Math.floor((total / n) * 100) / 100;
    amountOf = (i) => (i === n - 1 ? round2(total - share * (n - 1)) : share);
  } else {
    amountOf = () => total;
  }

  return term
    .map((p, i) => ({ ...p, amountILS: amountOf(i) }))
    .filter((p) => p.periodStart <= upToDate);
}

/** One collection charge per installment; recognition may span several
 * original rental periods. The original agreement, not a mutable receipt or
 * an arbitrary payment date, determines the income for each period. */
export function recognitionForPlan(contract:ScheduleInput, plan?: {recognitionSnapshot?:RecognitionPeriod[]|null;totalILS:string|number}|null):RecognitionPeriod[]{
  if(!plan?.recognitionSnapshot)return contractChargeSchedule(contract,contract.endDate).map(p=>({periodStart:p.periodStart,periodEnd:p.periodEnd,amountILSCents:Math.round(p.amountILS*100)})).filter(p=>p.amountILSCents>0);
  const rows=plan.recognitionSnapshot;
  const total=paymentAmountCents(plan.totalILS);
  if(!Array.isArray(rows)||!rows.length||rows.length>600||rows.some((r,i)=>!r||r.periodStart<contract.startDate||r.periodEnd>contract.endDate||(i>0&&r.periodStart<=rows[i-1].periodEnd)))throw new Error("Invalid recognition snapshot");
  matchPaymentRecognition(rows,[{id:1,dueDate:contract.startDate,amountILSCents:total}]);
  return rows;
}

export async function approvedPaymentSchedule(exec: Exec, contract: ContractLike) {
  const [plan] = await exec.select().from(contractPaymentPlansTable).where(and(
    eq(contractPaymentPlansTable.contractId, contract.id), eq(contractPaymentPlansTable.status, "approved"),
  ));
  if (!plan) return null;
  const rows = await exec.select().from(contractPaymentInstallmentsTable)
    .where(eq(contractPaymentInstallmentsTable.planId, plan.id)).orderBy(asc(contractPaymentInstallmentsTable.position));
  const recognition = recognitionForPlan(contract,plan);
  const validated = validatePaymentPlan({total:plan.total,startDate:contract.startDate,endDate:contract.endDate,rows,requireComplete:true});
  if (recognition.reduce((sum,p)=>sum+p.amountILSCents,0) !== paymentAmountCents(plan.totalILS)) {
    throw Object.assign(new Error("قيمة العقد تغيّرت عن جدول الدفعات المعتمد"), {status:409, expose:true});
  }
  const originalIds=rows.flatMap(r=>r.carriedInstallmentId==null?[]:[r.carriedInstallmentId]);
  if(originalIds.length){
    const originals=await exec.select({row:contractPaymentInstallmentsTable,plan:contractPaymentPlansTable}).from(contractPaymentInstallmentsTable).innerJoin(contractPaymentPlansTable,eq(contractPaymentPlansTable.id,contractPaymentInstallmentsTable.planId)).where(inArray(contractPaymentInstallmentsTable.id,originalIds));
    if(new Set(originalIds).size!==originalIds.length||rows.some(r=>r.carriedInstallmentId!=null&&!originals.some(o=>o.row.id===r.carriedInstallmentId&&o.row.carriedInstallmentId==null&&o.plan.contractId===contract.id&&o.plan.status==="superseded"&&o.plan.currency===plan.currency&&o.plan.revision<plan.revision&&o.row.dueDate===r.dueDate&&paymentAmountCents(o.row.amount)===paymentAmountCents(r.amount))))throw Object.assign(new Error("هوية الدفعة المحمولة غير مطابقة"),{status:409,expose:true});
  }
  const installments = convertPaymentPlanToILS(validated, plan.totalILS).map((p,i)=>({...p,id:rows[i].id,carriedChargeId:rows[i].carriedChargeId,carriedInstallmentId:rows[i].carriedInstallmentId}));
  const slices = matchPaymentRecognition(recognition,installments);
  return { plan, installments, slices };
}

/**
 * Generate rent charges for a contract, one per payment period, from its start
 * up to `upToDate` (and never past the contract end or its paymentCount). Each
 * charge is what that period costs under the contract's rent basis — see
 * contractChargeSchedule. Returns the charges actually created.
 *
 * Idempotent: a period that already has a LIVE charge is skipped. The caller
 * holds the tenant receivables lock (every caller does — see
 * lockTenantReceivables), which is what makes reading the existing periods and
 * then inserting race-free; the partial unique index on rent_charges is the
 * backstop, and it deliberately ignores cancelled rows so a voided period can
 * be generated again.
 */
export async function generateChargesForContract(tx: Exec, contract: ContractLike, upToDate: string, createdBy?: number | null, fromDate = contract.startDate) {
  const manual = await approvedPaymentSchedule(tx, contract);
  const links=await readContractInstallmentChequeLinks(tx,contract.id);
  if (hasUnresolvedInstallmentLinks(links,contract,manual?.plan.id??null)) throw Object.assign(new Error("توجد شيكات مرتبطة بدفعات غير متوافقة مع الجدول المعتمد؛ يلزم مراجعة الارتباط قبل التوليد"),{status:409,expose:true});
  if (manual) {
    const live = await tx.select({id:rentChargesTable.id,installmentId:rentChargesTable.paymentInstallmentId}).from(rentChargesTable).where(and(
      eq(rentChargesTable.contractId,contract.id),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"),
    ));
    const carried = new Set(manual.installments.flatMap(p=>p.carriedChargeId==null?[]:[p.carriedChargeId]));
    const ids = new Set(manual.installments.map(p=>p.carriedInstallmentId??p.id));
    if (live.some(r=>!carried.has(r.id)&&(r.installmentId==null||!ids.has(r.installmentId))) || [...carried].some(id=>!live.some(r=>r.id===id))) throw Object.assign(new Error("توجد استحقاقات لا تتوافق مع الجدول المعتمد؛ أوقف التوليد للمراجعة"),{status:409,expose:true});
    const taken = new Set(live.map(r=>r.installmentId));
    const pending = manual.installments.filter(p=>p.carriedChargeId==null && p.dueDate>=fromDate && p.dueDate<=upToDate && !taken.has(p.carriedInstallmentId??p.id));
    if (!pending.length) return [];
    return tx.insert(rentChargesTable).values(pending.map(p=>{
      const slices = manual.slices.filter(s=>s.installmentId===p.id);
      return {contractId:contract.id,tenantId:contract.tenantId,paymentInstallmentId:p.carriedInstallmentId??p.id,
        periodStart:slices[0].periodStart,periodEnd:slices[slices.length-1].periodEnd,dueDate:p.dueDate,
        amountILS:(p.amountILSCents/100).toFixed(2),createdBy:createdBy??null};
    })).returning();
  }
  const schedule = contractChargeSchedule(contract, upToDate).filter(p=>p.periodStart>=fromDate);
  if (schedule.length === 0) return [];

  const live = await tx
    .select({ periodStart: rentChargesTable.periodStart })
    .from(rentChargesTable)
    .where(and(
      eq(rentChargesTable.contractId, contract.id),
      eq(rentChargesTable.kind, "rent"),
      ne(rentChargesTable.status, "cancelled"),
    ));
  const taken = new Set(live.map((r) => r.periodStart));

  const pending = schedule.filter((p) => !taken.has(p.periodStart));
  if (pending.length === 0) return [];

  return await tx
    .insert(rentChargesTable)
    .values(pending.map((p) => ({
      contractId: contract.id,
      tenantId: contract.tenantId,
      periodStart: p.periodStart,
      periodEnd: p.periodEnd,
      dueDate: p.periodStart,
      amountILS: String(p.amountILS),
      createdBy: createdBy ?? null,
    })))
    .returning();
}

/** Σ (amount − allocated) over a tenant's non-cancelled charges (what they owe). */
export async function tenantAmountDueILS(exec: Exec, tenantId: number): Promise<number> {
  const [row] = await exec
    .select({ due: sql<string>`coalesce(sum(${rentChargesTable.amountILS} - ${rentChargesTable.allocatedILS}), 0)` })
    .from(rentChargesTable)
    .where(and(eq(rentChargesTable.tenantId, tenantId), ne(rentChargesTable.status, "cancelled")));
  return Number(row?.due ?? 0);
}

/**
 * Apply a tenant receipt to open charges FIFO (oldest due first) up to
 * `amountILS`. Writes receipt_allocations and bumps each charge's allocated
 * amount + status. Returns the total allocated (≤ amountILS; the rest is an
 * unallocated credit). Must run in the caller's transaction.
 */
export async function allocateReceiptFIFO(
  tx: Exec,
  p: { receiptVoucherId: number; tenantId: number; amountILS: number | string },
): Promise<number> {
  let remaining = Number(p.amountILS);
  if (!(remaining > 0)) return 0;
  const open = await tx
    .select()
    .from(rentChargesTable)
    .where(and(eq(rentChargesTable.tenantId, p.tenantId), eq(rentChargesTable.status, "open"), sql`not exists (select 1 from ${installmentChequeLinksTable} il where il.payment_installment_id=${rentChargesTable.paymentInstallmentId}) and not exists (select 1 from ${receiptAllocationsTable} a join ${receiptContractSettlementsTable} s on s.receipt_voucher_id=a.receipt_voucher_id where a.rent_charge_id=${rentChargesTable.id}) and not exists (select 1 from audit_log e where (case when e.entity_type in ('receipt_credit_release','foreign_credit_release') then e.details::jsonb->>'chargeId' else null end)="rent_charges"."id"::text)`))
    .orderBy(asc(rentChargesTable.dueDate), asc(rentChargesTable.id));

  let allocated = 0;
  for (const charge of open) {
    if (remaining <= 0.005) break;
    const chargeRemaining = Number(charge.amountILS) - Number(charge.allocatedILS);
    if (chargeRemaining <= 0.005) continue;
    const alloc = Math.min(remaining, chargeRemaining);
    await tx.insert(receiptAllocationsTable).values({
      receiptVoucherId: p.receiptVoucherId,
      rentChargeId: charge.id,
      amountILS: alloc.toFixed(2),
    });
    const newAllocated = Number(charge.allocatedILS) + alloc;
    await tx.update(rentChargesTable).set({
      allocatedILS: newAllocated.toFixed(2),
      status: newAllocated >= Number(charge.amountILS) - 0.005 ? "settled" : "open",
    }).where(eq(rentChargesTable.id, charge.id));
    remaining -= alloc;
    allocated += alloc;
  }
  return allocated;
}

/**
 * Reverse every allocation a receipt made: subtract from each charge's allocated
 * amount, reopen it if no longer fully settled (never touching a cancelled
 * charge), and delete the allocation rows. Used before editing/deleting a
 * receipt so the FIFO application can be recomputed or removed cleanly.
 */
export async function deallocateReceipt(tx: Exec, receiptVoucherId: number): Promise<void> {
  const allocs = await tx.select().from(receiptAllocationsTable).where(eq(receiptAllocationsTable.receiptVoucherId, receiptVoucherId));
  for (const a of allocs) {
    const [charge] = await tx.select().from(rentChargesTable).where(eq(rentChargesTable.id, a.rentChargeId));
    if (charge) {
      const newAllocated = Number(charge.allocatedILS) - Number(a.amountILS);
      const clamped = newAllocated < 0 ? 0 : newAllocated;
      await tx.update(rentChargesTable).set({
        allocatedILS: clamped.toFixed(2),
        status: charge.status === "cancelled" ? "cancelled" : (clamped >= Number(charge.amountILS) - 0.005 ? "settled" : "open"),
      }).where(eq(rentChargesTable.id, charge.id));
    }
    await tx.delete(receiptAllocationsTable).where(eq(receiptAllocationsTable.id, a.id));
  }
}

/**
 * A tenant's already-collected-but-unallocated money: for every receipt that
 * has a live cash effect (any non-cheque method, or a cheque-method receipt
 * whose linked cheque has actually cleared — never a pending/bounced one,
 * matching the settle-on-clear rule elsewhere), the slice of its amount not
 * yet consumed by receipt_allocations. Oldest receipt first (FIFO on the
 * credit side, mirroring FIFO on the charge side in reconcileTenantCredit).
 */
export async function tenantUnallocatedReceipts(
  exec: Exec, tenantId: number,
): Promise<Array<{ receiptVoucherId: number; leftoverILS: number }>> {
  const receipts = await exec
    .select({
      id: receiptVouchersTable.id, amountILS: receiptVouchersTable.amountILS,
      paymentMethod: receiptVouchersTable.paymentMethod, chequeStatus: chequesTable.status,
      protectedReceipt: sql<boolean>`exists(select 1 from ${installmentChequeLinksTable} il where il.cheque_id=${chequesTable.id}) or exists(select 1 from ${receiptContractSettlementsTable} cs where cs.receipt_voucher_id=${receiptVouchersTable.id})`,
    })
    .from(receiptVouchersTable)
    .leftJoin(chequesTable, eq(chequesTable.receiptVoucherId, receiptVouchersTable.id))
    .where(eq(receiptVouchersTable.tenantId, tenantId))
    .orderBy(asc(receiptVouchersTable.date), asc(receiptVouchersTable.id));
  // Scoped settlements are never consumed by generic tenant FIFO, including FX differences.
  const live = receipts.filter((r) => !r.protectedReceipt && (r.paymentMethod !== "cheque" || r.chequeStatus === "cleared"));
  if (live.length === 0) return [];

  const sums = await exec
    .select({ receiptVoucherId: receiptAllocationsTable.receiptVoucherId, total: sql<string>`sum(${receiptAllocationsTable.amountILS})` })
    .from(receiptAllocationsTable)
    .where(inArray(receiptAllocationsTable.receiptVoucherId, live.map((r) => r.id)))
    .groupBy(receiptAllocationsTable.receiptVoucherId);
  const allocatedOf = Object.fromEntries(sums.map((s) => [s.receiptVoucherId, Number(s.total)]));

  return live
    .map((r) => ({ receiptVoucherId: r.id, leftoverILS: round2(Number(r.amountILS) - (allocatedOf[r.id] ?? 0)) }))
    .filter((r) => r.leftoverILS > 0.005);
}

/**
 * Reconcile a tenant's unallocated credit against their currently open rent
 * charges — FIFO on both sides at once (oldest open charge first, drawn from
 * the oldest leftover-bearing receipt first). Rent-charge issuance stays a
 * manual, managerial decision (freeze: generation date is never automatic),
 * but once a charge exists, money the tenant already paid — before that
 * charge existed to absorb it — settles it immediately, instead of sitting
 * unnoticed until staff happen to re-check the account. Idempotent: a
 * receipt/charge pair once recorded in receipt_allocations is never
 * revisited, so calling this again (or after a generation call that created
 * no new charge) is a no-op. Posts no ledger entry of its own — the charge's
 * accrual and the receipt's cash-in each already posted their own balanced
 * entry against the same receivable account when they were created; this
 * only updates the FIFO/aging view in rent_charges + receipt_allocations.
 * Concurrency-safe only if the caller holds lockTenantReceivables(tx, tenantId)
 * for this tenant (every call site below does).
 */
export async function reconcileTenantCredit(tx: Exec, tenantId: number): Promise<number> {
  const credits = await tenantUnallocatedReceipts(tx, tenantId);
  if (credits.length === 0) return 0;

  const open = await tx
    .select()
    .from(rentChargesTable)
    .where(and(eq(rentChargesTable.tenantId, tenantId), eq(rentChargesTable.status, "open"), sql`not exists (select 1 from ${installmentChequeLinksTable} il where il.payment_installment_id=${rentChargesTable.paymentInstallmentId}) and not exists (select 1 from ${receiptAllocationsTable} a join ${receiptContractSettlementsTable} s on s.receipt_voucher_id=a.receipt_voucher_id where a.rent_charge_id=${rentChargesTable.id}) and not exists (select 1 from audit_log e where (case when e.entity_type in ('receipt_credit_release','foreign_credit_release') then e.details::jsonb->>'chargeId' else null end)="rent_charges"."id"::text)`))
    .orderBy(asc(rentChargesTable.dueDate), asc(rentChargesTable.id));
  if (open.length === 0) return 0;

  let ci = 0;
  let totalApplied = 0;
  for (const charge of open) {
    if (ci >= credits.length) break;
    let chargeRemaining = round2(Number(charge.amountILS) - Number(charge.allocatedILS));
    if (chargeRemaining <= 0.005) continue;
    let appliedToCharge = 0;
    while (chargeRemaining > 0.005 && ci < credits.length) {
      const credit = credits[ci];
      if (credit.leftoverILS <= 0.005) { ci++; continue; }
      const alloc = round2(Math.min(chargeRemaining, credit.leftoverILS));
      await tx.insert(receiptAllocationsTable).values({
        receiptVoucherId: credit.receiptVoucherId, rentChargeId: charge.id, amountILS: alloc.toFixed(2),
      });
      chargeRemaining = round2(chargeRemaining - alloc);
      credit.leftoverILS = round2(credit.leftoverILS - alloc);
      appliedToCharge = round2(appliedToCharge + alloc);
      if (credit.leftoverILS <= 0.005) ci++;
    }
    if (appliedToCharge > 0) {
      const newAllocated = round2(Number(charge.allocatedILS) + appliedToCharge);
      await tx.update(rentChargesTable).set({
        allocatedILS: newAllocated.toFixed(2),
        status: newAllocated >= Number(charge.amountILS) - 0.005 ? "settled" : "open",
      }).where(eq(rentChargesTable.id, charge.id));
      totalApplied = round2(totalApplied + appliedToCharge);
    }
  }
  return totalApplied;
}

// ─── Late fees (Phase 2, slice 9) ────────────────────────────────────────────

export interface LateFeePolicy {
  enabled: boolean;
  graceDays: number;
  mode: "percent" | "flat";
  rate: number; // percent of outstanding (percent) or ILS amount (flat)
}

export interface LateFeeCandidate {
  sourceChargeId: number;
  paymentInstallmentId?: number | null;
  contractId: number;
  tenantId: number;
  periodStart: string;
  periodEnd: string;
  outstandingILS: number;
  feeILS: number;
}

const feeFor = (policy: LateFeePolicy, outstanding: number): number =>
  policy.mode === "flat" ? round2(policy.rate) : round2((outstanding * policy.rate) / 100);

/**
 * Overdue rent charges eligible for a late fee as of `asOf`: kind='rent', still
 * open, outstanding > 0, past their due date by more than the grace period, and
 * without an existing late-fee charge. Returns the fee each would incur. Pure
 * read — writes nothing.
 */
export async function computeLateFees(exec: Exec, policy: LateFeePolicy, asOf: string): Promise<LateFeeCandidate[]> {
  if (!policy.enabled || !(policy.rate > 0)) return [];
  const cutoff = addDays(asOf, -Math.max(0, Math.trunc(policy.graceDays))); // due on/before cutoff = past grace
  const rows = await exec
    .select()
    .from(rentChargesTable)
    .where(and(
      eq(rentChargesTable.kind, "rent"),
      eq(rentChargesTable.status, "open"),
      lte(rentChargesTable.dueDate, cutoff),
    ))
    .orderBy(asc(rentChargesTable.dueDate), asc(rentChargesTable.id));
  const out: LateFeeCandidate[] = [];
  for (const c of rows) {
    const outstanding = round2(Number(c.amountILS) - Number(c.allocatedILS));
    if (outstanding <= 0.005) continue;
    const [existing] = await exec.select({ id: rentChargesTable.id }).from(rentChargesTable).where(eq(rentChargesTable.sourceChargeId, c.id));
    if (existing) continue;
    const feeILS = feeFor(policy, outstanding);
    if (feeILS <= 0.005) continue;
    out.push({ sourceChargeId: c.id, paymentInstallmentId: c.paymentInstallmentId, contractId: c.contractId, tenantId: c.tenantId, periodStart: c.periodStart, periodEnd: c.periodEnd, outstandingILS: outstanding, feeILS });
  }
  return out;
}

/**
 * Apply late fees as of `asOf`: for every eligible overdue charge, insert a
 * late-fee rent charge (kind='late_fee', source_charge_id set, due `asOf`).
 * Idempotent via the unique source_charge_id. Returns the charges created; the
 * caller posts each one's ledger accrual (DR Late-fee Income / CR Receivable).
 */
export async function applyLateFees(tx: Exec, policy: LateFeePolicy, asOf: string, createdBy?: number | null) {
  const candidates = await computeLateFees(tx, policy, asOf);
  const created: Array<typeof rentChargesTable.$inferSelect> = [];
  for (const cand of candidates) {
    const [row] = await tx
      .insert(rentChargesTable)
      .values({
        contractId: cand.contractId, tenantId: cand.tenantId,
        periodStart: cand.periodStart, periodEnd: cand.periodEnd, dueDate: asOf,
        kind: "late_fee", sourceChargeId: cand.sourceChargeId, paymentInstallmentId: cand.paymentInstallmentId ?? null,
        amountILS: cand.feeILS.toFixed(2), createdBy: createdBy ?? null,
        notes: `رسوم تأخير على استحقاق #${cand.sourceChargeId}`,
      })
      .onConflictDoNothing({ target: rentChargesTable.sourceChargeId })
      .returning();
    if (row) created.push(row);
  }
  return created;
}
