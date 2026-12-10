import { db, contractsTable, tenantsTable, unitsTable, rentChargesTable, contractPaymentPlansTable, contractPaymentInstallmentsTable, chargeAdjustmentsTable } from "@workspace/db";
import { and, eq, ne, sql } from "drizzle-orm";
import { contractChargeSchedule, recognitionForPlan } from "./receivables";
import { validatePaymentPlan, convertPaymentPlanToILS, type PaymentPlanRow } from "./paymentPlan";
import { contractOutstanding } from "./contractOutstanding";

type InstallmentRow=PaymentPlanRow & {id:number;carriedChargeId:number|null;carriedInstallmentId:number|null};
type IssuedRow={id:number;installmentId:number|null;periodStart:string;dueDate:string;amount:string;adjustment:string;paid:string;postedAllocated:string};
const cents=(value:string|number)=>Math.round(Number(value)*100);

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
    installmentRows: sql<InstallmentRow[]>`coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'carriedChargeId',i.carried_charge_id,'carriedInstallmentId',i.carried_installment_id,'dueDate', i.due_date::text, 'amount', i.amount::text) order by i.position) from ${contractPaymentInstallmentsTable} i where i.plan_id = ${contractPaymentPlansTable.id}), '[]'::jsonb)`,
    issuedRows: sql<IssuedRow[]>`coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'installmentId',r.payment_installment_id,'periodStart',r.period_start::text,'dueDate',r.due_date::text,'amount',r.amount_ils::text,'postedAllocated',r.allocated_ils::text,'adjustment',coalesce((select sum(a.delta_ils) from charge_adjustments a where a.charge_id=r.id),0)::text,'paid',coalesce((select sum(x.amount_ils) from receipt_allocations x join receipt_vouchers v on v.id=x.receipt_voucher_id where x.rent_charge_id=r.id and (v.payment_method<>'cheque' or exists(select 1 from cheques ch where ch.receipt_voucher_id=v.id and ch.status='cleared'))),0)::text)) from rent_charges r where r.contract_id="contracts"."id" and r.kind='rent' and r.status<>'cancelled'),'[]'::jsonb)`,
    linkedAdvance: sql<string>`coalesce((select sum(coalesce((select case when s.contract_currency='ILS' then s.unallocated_booked_ils when "contract_payment_plans"."total">0 then round(s.unallocated_receipt_amount*"contract_payment_plans"."total_ils"/"contract_payment_plans"."total",2) else 0 end from receipt_contract_settlements s where s.receipt_voucher_id=v.id),greatest(0,v.amount_ils-coalesce((select sum(x.amount_ils) from receipt_allocations x where x.receipt_voucher_id=v.id),0)))) from receipt_vouchers v where v.contract_id="contracts"."id" and v.tenant_id="contracts"."tenant_id" and (v.payment_method<>'cheque' or exists(select 1 from cheques ch where ch.receipt_voucher_id=v.id and ch.status='cleared'))),0)`,
    unlinkedCredit: sql<string>`coalesce((select sum(greatest(0,v.amount_ils-coalesce((select sum(x.amount_ils) from receipt_allocations x where x.receipt_voucher_id=v.id),0))) from receipt_vouchers v where v.contract_id is null and v.tenant_id="contracts"."tenant_id" and (v.payment_method<>'cheque' or exists(select 1 from cheques ch where ch.receipt_voucher_id=v.id and ch.status='cleared'))),0)`,
  }).from(contractsTable)
    .leftJoin(tenantsTable, eq(tenantsTable.id, contractsTable.tenantId))
    .leftJoin(unitsTable, eq(unitsTable.id, contractsTable.unitId))
    .leftJoin(contractPaymentPlansTable,and(eq(contractPaymentPlansTable.contractId,contractsTable.id),eq(contractPaymentPlansTable.status,"approved")))
    .where(contractId==null?undefined:eq(contractsTable.id,contractId)).orderBy(contractsTable.createdAt);
  return rows.map(({contract:c, tenantName, unitNumber, plan, installmentRows, adjustmentsILS,hasFinancialHistory,issuedRows,linkedAdvance,unlinkedCredit}) => {
    const periods = plan?.recognitionSnapshot?recognitionForPlan(c,plan).map(p=>({periodStart:p.periodStart,periodEnd:p.periodEnd,amountILS:p.amountILSCents/100})):contractChargeSchedule(c,c.endDate);
    const manual = plan ? convertPaymentPlanToILS(validatePaymentPlan({
      total:plan.total,startDate:c.startDate,endDate:c.endDate,rows:installmentRows,requireComplete:true,
    }),plan.totalILS).map((p,i)=>({...p,id:installmentRows[i].id,carriedChargeId:installmentRows[i].carriedChargeId,carriedInstallmentId:installmentRows[i].carriedInstallmentId})).sort((a,b)=>a.dueDate.localeCompare(b.dueDate)) : null;
    const schedule=manual?manual.map(p=>({key:"i:"+p.id,dueDate:p.dueDate,cents:p.amountILSCents})):periods.map(p=>({key:"p:"+p.periodStart,dueDate:p.periodStart,cents:cents(p.amountILS)}));
    const today=new Date().toISOString().slice(0,10),cutoff=today.slice(0,4)+"-12-31";
    const issued=issuedRows.map(r=>({key:manual?"i:"+(manual.find(p=>p.carriedChargeId===r.id||(p.carriedInstallmentId!=null&&p.carriedInstallmentId===r.installmentId))?.id??r.installmentId):"p:"+r.periodStart,dueDate:r.dueDate,amountCents:cents(r.amount),adjustmentCents:cents(r.adjustment),paidCents:cents(r.paid),postedAllocatedCents:cents(r.postedAllocated)}));
    const contractualBalance=contractOutstanding(schedule,issued,cents(linkedAdvance),cents(unlinkedCredit),cutoff,today);
    return {
      ...c,
      hasFinancialHistory,
      contractualBalance,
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
