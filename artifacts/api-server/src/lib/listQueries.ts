import { db, contractsTable, tenantsTable, unitsTable, rentChargesTable } from "@workspace/db";
import { eq, ne, sql } from "drizzle-orm";
import { contractChargeSchedule } from "./receivables";

// One query and one statement snapshot instead of three independent reads.
// Keep the original schedule function, currency conversion and response fields.
export async function listContracts() {
  const rows = await db.select({
    contract: contractsTable,
    tenantName: tenantsTable.name,
    unitNumber: unitsTable.unitNumber,
  }).from(contractsTable)
    .leftJoin(tenantsTable, eq(tenantsTable.id, contractsTable.tenantId))
    .leftJoin(unitsTable, eq(unitsTable.id, contractsTable.unitId))
    .orderBy(contractsTable.createdAt);
  return rows.map(({contract:c, tenantName, unitNumber}) => {
    const periods = contractChargeSchedule(c, c.endDate);
    return {
      ...c,
      displaySchedule: {
        count: periods.length,
        firstILS: periods[0]?.amountILS ?? null,
        lastILS: periods[periods.length-1]?.amountILS ?? null,
        totalILS: Math.round(periods.reduce((sum,p)=>sum+p.amountILS,0)*100)/100,
      },
      rentAmount: Number(c.rentAmount),
      exchangeRate: Number(c.exchangeRate),
      rentAmountILS: Number(c.rentAmountILS),
      depositAmount: c.depositAmount != null ? Number(c.depositAmount) : null,
      tenantName: tenantName ?? "",
      unitNumber: unitNumber ?? "",
    };
  });
}

// Identical live dues formula, joined on a single snapshot. No cache.
export async function listTenants() {
  const dues = db.select({
    tenantId: rentChargesTable.tenantId,
    due: sql<string>`coalesce(sum(${rentChargesTable.amountILS} - ${rentChargesTable.allocatedILS}), 0)`.as("due"),
  }).from(rentChargesTable).where(ne(rentChargesTable.status,"cancelled"))
    .groupBy(rentChargesTable.tenantId).as("dues");
  const rows = await db.select({tenant:tenantsTable, due:dues.due})
    .from(tenantsTable).leftJoin(dues,eq(dues.tenantId,tenantsTable.id))
    .orderBy(tenantsTable.name);
  return rows.map(({tenant,due})=>({...tenant,balance:Number(tenant.balance),amountDueILS:Number(due??0)}));
}
