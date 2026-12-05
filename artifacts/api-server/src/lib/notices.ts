// ---------------------------------------------------------------------------
// Notices / alerts (Phase 2, slice 10). Read-only, computed operational alerts:
//   * contracts expiring within a horizon (active, endDate in [today, today+N])
//   * tenants with overdue receivables (past-due buckets of the aging report)
//   * active contracts whose elapsed periods were never accrued
// Nothing here writes. Powers the arrears / notices dashboard and the header
// bell, which are now one source instead of two that disagreed.
// ---------------------------------------------------------------------------
import { db, contractsTable, tenantsTable, unitsTable, rentChargesTable } from "@workspace/db";
import { and, asc, eq, gte, lte, ne, sql } from "drizzle-orm";
import { agingReport } from "./reports";
import { enumerateChargePeriods } from "./receivables";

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
  counts: { expiring: number; overdue: number; missingCharges: number };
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
    })
    .from(contractsTable)
    .leftJoin(tenantsTable, eq(tenantsTable.id, contractsTable.tenantId))
    .where(eq(contractsTable.status, "active"))
    .orderBy(asc(contractsTable.id));

  const accruedPerContract = await exec
    .select({
      contractId: rentChargesTable.contractId,
      periods: sql<string>`count(*)`,
      accrued: sql<string>`coalesce(sum(${rentChargesTable.amountILS}), 0)`,
    })
    .from(rentChargesTable)
    .where(and(ne(rentChargesTable.status, "cancelled"), eq(rentChargesTable.kind, "rent")))
    .groupBy(rentChargesTable.contractId);
  const accruedBy = Object.fromEntries(
    accruedPerContract.map((r) => [r.contractId, { periods: Number(r.periods), accrued: Number(r.accrued) }]),
  );

  const contractsMissingCharges: ContractMissingCharges[] = [];
  for (const c of activeContracts) {
    const periods = enumerateChargePeriods(c, asOf);
    const expectedILS = round2(periods.length * Number(c.rentAmountILS));
    const seen = accruedBy[c.id] ?? { periods: 0, accrued: 0 };
    const missingILS = round2(expectedILS - seen.accrued);
    if (missingILS <= 0.005) continue;
    contractsMissingCharges.push({
      contractId: c.id, contractNumber: c.contractNumber,
      tenantId: c.tenantId, tenantName: c.tenantName ?? null,
      periodsElapsed: periods.length, periodsAccrued: seen.periods,
      expectedILS, accruedILS: round2(seen.accrued), missingILS,
    });
  }
  contractsMissingCharges.sort((a, b) => b.missingILS - a.missingILS);

  return {
    asOf, expiryHorizonDays: horizonDays, receivables,
    expiringContracts, overdueTenants, contractsMissingCharges,
    counts: {
      expiring: expiringContracts.length,
      overdue: overdueTenants.length,
      missingCharges: contractsMissingCharges.length,
    },
  };
}
