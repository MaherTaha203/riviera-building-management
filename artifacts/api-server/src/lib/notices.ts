// ---------------------------------------------------------------------------
// Notices / alerts (Phase 2, slice 10). Read-only, computed operational alerts:
//   * contracts expiring within a horizon (active, endDate in [today, today+N])
//   * tenants with overdue receivables (past-due buckets of the aging report)
//   * active contracts whose elapsed periods were never accrued
//   * active contracts charged MORE than their schedule says those periods cost
// Nothing here writes. Powers the arrears / notices dashboard and the header
// bell, which are now one source instead of two that disagreed.
// ---------------------------------------------------------------------------
import { db, contractsTable, tenantsTable, unitsTable, rentChargesTable, contractPaymentPlansTable, chargeAdjustmentsTable } from "@workspace/db";
import { and, asc, eq, gte, lte, ne, sql } from "drizzle-orm";
import { agingReport } from "./reports";
import { contractChargeSchedule, approvedPaymentSchedule } from "./receivables";

type Exec = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface ExpiringContract {
  contractId: number;
  contractNumber: string;
  tenantId: number;
  tenantName: string | null;
  unitId: number;
  unitNumber: string | null;
  endDate: string;
  daysToExpiry: number;
}

export interface OverdueTenant {
  tenantId: number;
  tenantName: string | null;
  overdueILS: number;   // past-due only (excludes not-yet-due "current")
  totalDueILS: number;  // whole outstanding incl. current
}

export interface ContractMissingCharges {
  contractId: number;
  contractNumber: string;
  tenantId: number;
  tenantName: string | null;
  periodsElapsed: number;
  periodsAccrued: number;
  expectedILS: number;
  accruedILS: number;
  missingILS: number;
}

/** A contract charged MORE than its own schedule says those periods cost. */
export interface ContractOverAccrued {
  contractId: number;
  contractNumber: string;
  tenantId: number;
  tenantName: string | null;
  /** Σ of the contract's live rent charges. */
  chargedILS: number;
  /** Σ of what the contract's schedule says those same periods cost. */
  scheduledILS: number;
  excessILS: number;
  /** Charges whose amount differs from their period's scheduled amount. */
  mismatchedPeriods: number;
  /** Charges for a period the contract's schedule does not contain at all. */
  unscheduledPeriods: number;
}

/**
 * Building-wide receivables, straight from the aging report's own totals.
 * Surfaced here so the dashboard headline, the bell and the arrears page all
 * read one number instead of each deriving its own. Note that overdueTenants
 * below is filtered to tenants with a past-due slice, so summing that list
 * would miss anyone whose whole balance is merely not yet due — these totals
 * are the ones to report.
 */
export interface ReceivablesTotals {
  totalILS: number;
  currentILS: number;
  overdueILS: number;
}

export interface Notices {
  asOf: string;
  expiryHorizonDays: number;
  receivables: ReceivablesTotals;
  expiringContracts: ExpiringContract[];
  overdueTenants: OverdueTenant[];
  contractsMissingCharges: ContractMissingCharges[];
  contractsOverAccrued: ContractOverAccrued[];
  counts: { expiring: number; overdue: number; missingCharges: number; overAccrued: number };
}

const addDaysStr = (dateStr: string, n: number): string => {
  const [y, m, d] = dateStr.split("-").map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  base.setUTCDate(base.getUTCDate() + n);
  return base.toISOString().slice(0, 10);
};
const round2 = (n: number): number => Math.round(n * 100) / 100;
const daysBetween = (a: string, b: string): number => {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
};

export async function computeNotices(exec: Exec = db, opts: { asOf?: string; expiryHorizonDays?: number } = {}): Promise<Notices> {
  const asOf = opts.asOf ?? new Date().toISOString().slice(0, 10);
  const horizonDays = opts.expiryHorizonDays ?? 60;
  const horizon = addDaysStr(asOf, horizonDays);

  const rows = await exec
    .select({
      contractId: contractsTable.id,
      contractNumber: contractsTable.contractNumber,
      tenantId: contractsTable.tenantId,
      tenantName: tenantsTable.name,
      unitId: contractsTable.unitId,
      unitNumber: unitsTable.unitNumber,
      endDate: contractsTable.endDate,
    })
    .from(contractsTable)
    .leftJoin(tenantsTable, eq(tenantsTable.id, contractsTable.tenantId))
    .leftJoin(unitsTable, eq(unitsTable.id, contractsTable.unitId))
    .where(and(eq(contractsTable.status, "active"), gte(contractsTable.endDate, asOf), lte(contractsTable.endDate, horizon)))
    .orderBy(asc(contractsTable.endDate));

  const expiringContracts: ExpiringContract[] = rows.map((r) => ({
    ...r, tenantName: r.tenantName ?? null, unitNumber: r.unitNumber ?? null,
    daysToExpiry: daysBetween(asOf, r.endDate),
  }));

  // Overdue tenants from the aging report: past-due = total − current.
  const aging = await agingReport(exec, asOf);
  const receivables: ReceivablesTotals = {
    totalILS: aging.totals.total,
    currentILS: aging.totals.current,
    overdueILS: round2(aging.totals.total - aging.totals.current),
  };
  const overdueTenants: OverdueTenant[] = aging.rows
    .map((r) => ({ tenantId: r.tenantId, tenantName: r.tenantName, overdueILS: Math.round((r.total - r.current) * 100) / 100, totalDueILS: r.total }))
    .filter((r) => r.overdueILS > 0.005)
    .sort((a, b) => b.overdueILS - a.overdueILS);

  // Active contracts whose elapsed periods were never accrued.
  //
  // Issuing rent charges is deliberately a manual, managerial act — the system
  // never accrues on a timer. The cost of that choice is that a contract can
  // sit active for months with nothing owed anywhere, and until now nothing
  // said so: the tenant simply looked debt-free. This is the signal that was
  // missing. Period boundaries come from the generator's own enumeration, so
  // the warning can never ask for a period generation would not create.
  const activeContracts = await exec
    .select({
      id: contractsTable.id,
      contractNumber: contractsTable.contractNumber,
      tenantId: contractsTable.tenantId,
      tenantName: tenantsTable.name,
      startDate: contractsTable.startDate,
      endDate: contractsTable.endDate,
      rentAmountILS: contractsTable.rentAmountILS,
      paymentFrequency: contractsTable.paymentFrequency,
      paymentCount: contractsTable.paymentCount,
      rentBasis: contractsTable.rentBasis,
    })
    .from(contractsTable)
    .leftJoin(tenantsTable, eq(tenantsTable.id, contractsTable.tenantId))
    .where(eq(contractsTable.status, "active"))
    .orderBy(asc(contractsTable.id));

  // Live rent charges per period, not a per-contract total: an aggregate hides
  // the very cases that matter. One oversized charge can outweigh several
  // un-accrued periods and leave the contract looking fully accrued — a
  // contract whose single April charge carried a stale 19,000 rent read as
  // "nothing missing" while eight months had never been charged at all.
  const liveCharges = await exec
    .select({
      id: rentChargesTable.id,
      contractId: rentChargesTable.contractId,
      periodStart: rentChargesTable.periodStart,
      paymentInstallmentId: rentChargesTable.paymentInstallmentId,
      // Compare original accrual to schedule, not the approved net adjustment.
      amountILS: sql<string>`(${rentChargesTable.amountILS} - coalesce((select sum(a.delta_ils) from ${chargeAdjustmentsTable} a where a.charge_id="rent_charges"."id"),0))`,
    })
    .from(rentChargesTable)
    .where(and(ne(rentChargesTable.status, "cancelled"), eq(rentChargesTable.kind, "rent")));
  const chargesBy = new Map<number, Array<{ id:number; periodStart: string; paymentInstallmentId: number | null; amount: number }>>();
  for (const r of liveCharges) {
    const list = chargesBy.get(r.contractId) ?? [];
    list.push({ id:r.id, periodStart: r.periodStart, paymentInstallmentId: r.paymentInstallmentId, amount: Number(r.amountILS) });
    chargesBy.set(r.contractId, list);
  }

  const contractsMissingCharges: ContractMissingCharges[] = [];
  const contractsOverAccrued: ContractOverAccrued[] = [];
  const approved = await exec.select({contractId:contractPaymentPlansTable.contractId}).from(contractPaymentPlansTable).where(eq(contractPaymentPlansTable.status,"approved"));
  const manualIds = new Set(approved.map(p=>p.contractId));
  for (const c of activeContracts) {
    if (manualIds.has(c.id)) {
      const plan=await approvedPaymentSchedule(exec,c);
      if (!plan) continue;
      const charges=chargesBy.get(c.id)??[];
      const carried=new Map(plan.installments.flatMap(p=>p.carriedChargeId==null?[]:[[p.carriedChargeId,p.id] as const]));
      const installmentOf=(r:typeof charges[number])=>carried.get(r.id)??r.paymentInstallmentId;
      const charged=new Map(charges.map(r=>[installmentOf(r),r.amount]));
      const expected=new Map(plan.installments.map(p=>[p.id,p.amountILSCents/100]));
      const elapsed=plan.installments.filter(p=>p.dueDate<=asOf);
      const missing=elapsed.filter(p=>!charged.has(p.id));
      const missingILS=round2(missing.reduce((n,p)=>n+p.amountILSCents/100,0));
      if(missingILS>0.005) contractsMissingCharges.push({
        contractId:c.id,contractNumber:c.contractNumber,tenantId:c.tenantId,tenantName:c.tenantName??null,
        periodsElapsed:elapsed.length,periodsAccrued:elapsed.length-missing.length,
        expectedILS:round2(elapsed.reduce((n,p)=>n+p.amountILSCents/100,0)),
        accruedILS:round2(elapsed.reduce((n,p)=>n+(charged.get(p.id)??0),0)),missingILS,
      });
      const chargedILS=round2(charges.reduce((n,r)=>n+r.amount,0));
      const scheduledILS=round2(charges.reduce((n,r)=>n+(expected.get(installmentOf(r)??-1)??0),0));
      const excessILS=round2(chargedILS-scheduledILS);
      if(excessILS>0.005) contractsOverAccrued.push({
        contractId:c.id,contractNumber:c.contractNumber,tenantId:c.tenantId,tenantName:c.tenantName??null,
        chargedILS,scheduledILS,excessILS,
        mismatchedPeriods:charges.filter(r=>Math.abs(r.amount-(expected.get(installmentOf(r)??-1)??0))>=0.005).length,
        unscheduledPeriods:charges.filter(r=>!expected.has(installmentOf(r)??-1)).length,
      });
      continue;
    }
    // The whole term's schedule, then the part of it that has already elapsed.
    // Comparing against the full term is what keeps a charge generated ahead of
    // time (next month's rent, issued early) from reading as an over-accrual.
    const term = contractChargeSchedule(c, c.endDate);
    const scheduledFor = new Map(term.map((p) => [p.periodStart, p.amountILS]));
    const elapsed = term.filter((p) => p.periodStart <= asOf);
    const charges = chargesBy.get(c.id) ?? [];
    const chargedFor = new Map(charges.map((r) => [r.periodStart, r.amount]));

    // Un-accrued: elapsed periods with no live charge, valued at what they
    // should cost.
    const unaccrued = elapsed.filter((p) => !chargedFor.has(p.periodStart));
    const missingILS = round2(unaccrued.reduce((s, p) => s + p.amountILS, 0));
    if (missingILS > 0.005) {
      contractsMissingCharges.push({
        contractId: c.id, contractNumber: c.contractNumber,
        tenantId: c.tenantId, tenantName: c.tenantName ?? null,
        periodsElapsed: elapsed.length,
        periodsAccrued: elapsed.length - unaccrued.length,
        expectedILS: round2(elapsed.reduce((s, p) => s + p.amountILS, 0)),
        accruedILS: round2(charges.filter((r) => r.periodStart <= asOf).reduce((s, r) => s + r.amount, 0)),
        missingILS,
      });
    }

    // Over-accrued: a charge that asks for more than its own period costs — a
    // stale rent left on a charge after the contract was corrected, or a charge
    // for a period the contract does not have at all. Measured per period
    // against that period's scheduled amount, so it says how much too much was
    // charged rather than merely that a total does not match.
    const chargedILS = round2(charges.reduce((s, r) => s + r.amount, 0));
    const scheduledILS = round2(charges.reduce((s, r) => s + (scheduledFor.get(r.periodStart) ?? 0), 0));
    const excessILS = round2(chargedILS - scheduledILS);
    if (excessILS > 0.005) {
      contractsOverAccrued.push({
        contractId: c.id, contractNumber: c.contractNumber,
        tenantId: c.tenantId, tenantName: c.tenantName ?? null,
        chargedILS, scheduledILS, excessILS,
        mismatchedPeriods: charges.filter((r) => Math.abs(r.amount - (scheduledFor.get(r.periodStart) ?? 0)) >= 0.005).length,
        unscheduledPeriods: charges.filter((r) => !scheduledFor.has(r.periodStart)).length,
      });
    }
  }
  contractsMissingCharges.sort((a, b) => b.missingILS - a.missingILS);
  contractsOverAccrued.sort((a, b) => b.excessILS - a.excessILS);

  return {
    asOf, expiryHorizonDays: horizonDays, receivables,
    expiringContracts, overdueTenants, contractsMissingCharges, contractsOverAccrued,
    counts: {
      expiring: expiringContracts.length,
      overdue: overdueTenants.length,
      missingCharges: contractsMissingCharges.length,
      overAccrued: contractsOverAccrued.length,
    },
  };
}
