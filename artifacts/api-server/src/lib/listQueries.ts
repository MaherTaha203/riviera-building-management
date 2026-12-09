import { db, contractsTable, tenantsTable, unitsTable, rentChargesTable, contractPaymentPlansTable, contractPaymentInstallmentsTable, chargeAdjustmentsTable } from "@workspace/db";
import { and, eq, ne, sql } from "drizzle-orm";
import { contractChargeSchedule, recognitionForPlan } from "./receivables";
import { validatePaymentPlan, convertPaymentPlanToILS, type PaymentPlanRow } from "./paymentPlan";

// One query and one statement snapshot instead of three independent reads.
// Keep the original schedule function, currency conversion and response fields.
export async function listContracts(contractId?:number) {
  const rows = await db.select({
    contract: contractsTable,
    tenantName: tenantsTable.name,
    unitNumber: unitsTable.unitNumber,
    plan: contractPaymentPlansTable,
    hasFinancialHistory:sql<boolean>`exists(select 1 from ${rentChargesTable} c where c.contract_id="contracts"."id")`,
    adjustmentsILS: sql<string>`coalesce((select sum(a.delta_ils) from ${chargeAdjustmentsTable} a join ${rentChargesTable} c on c.id=a.charge_id where c.contract_id="contracts"."id" and c.kind='rent' and c.status<>'cancelled'),0)`,
    installmentRows: sql<PaymentPlanRow[]>`coalesce((select jsonb_agg(jsonb_build_object('dueDate', i.due_date::text, 'amount', i.amount::text) order by i.position) from ${contractPaymentInstallmentsTable} i where i.plan_id = ${contractPaymentPlansTable.id}), '[]'::jsonb)`,
  }).from(contractsTable)
    .leftJoin(tenantsTable, eq(tenantsTable.id, contractsTable.tenantId))
    .leftJoin(unitsTable, eq(unitsTable.id, contractsTable.unitId))
    .leftJoin(contractPaymentPlansTable,and(eq(contractPaymentPlansTable.contractId,contractsTable.id),eq(contractPaymentPlansTable.status,"approved")))
    .where(contractId==null?undefined:eq(contractsTable.id,contractId)).orderBy(contractsTable.createdAt);
  return rows.map(({contract:c, tenantName, unitNumber, plan, installmentRows, adjustmentsILS,hasFinancialHistory}) => {
    const periods = plan?.recognitionSnapshot?recognitionForPlan(c,plan).map(p=>({periodStart:p.periodStart,periodEnd:p.periodEnd,amountILS:p.amountILSCents/100})):contractChargeSchedule(c,c.endDate);
    const manual = plan ? convertPaymentPlanToILS(validatePaymentPlan({
      total:plan.total,startDate:c.startDate,endDate:c.endDate,rows:installmentRows,requireComplete:true,
    }),plan.totalILS).sort((a,b)=>a.dueDate.localeCompare(b.dueDate)) : null;
    return {
      ...c,
      hasFinancialHistory,
      ...(Number(adjustmentsILS)!==0 ? {adjustmentsILS:Number(adjustmentsILS), netContractTotalILS:Math.round((periods.reduce((n,p)=>n+p.amountILS,0)+Number(adjustmentsILS))*100)/100} : {}),
      ...(manual ? { manualPaymentSchedule: {
        count:manual.length,firstILS:manual[0].amountILSCents/100,lastILS:manual[manual.length-1].amountILSCents/100,
        uniform:manual.every(p=>p.amountILSCents===manual[0].amountILSCents),
        totalILS:manual.reduce((n,p)=>n+p.amountILSCents,0)/100,
      } } : {}),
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
