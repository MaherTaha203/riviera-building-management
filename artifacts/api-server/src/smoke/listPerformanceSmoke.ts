import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { db, pool, contractsTable, tenantsTable, unitsTable, rentChargesTable, chargeAdjustmentsTable, contractPaymentPlansTable } from "@workspace/db";
import { and, eq, ne, sql } from "drizzle-orm";
import { contractChargeSchedule } from "../lib/receivables";
import { listContracts,listTenants } from "../lib/listQueries";
if(process.env.DATABASE_URL!=="postgres://ci:ci@localhost:5432/riviera_ci") throw Error("Refusing non-CI database");

async function oldContracts() {
  const contracts=await db.select().from(contractsTable).orderBy(contractsTable.createdAt);
  const tenants=await db.select({id:tenantsTable.id,name:tenantsTable.name}).from(tenantsTable);
  const units=await db.select({id:unitsTable.id,unitNumber:unitsTable.unitNumber}).from(unitsTable);
  const adjustments=await db.select({contractId:rentChargesTable.contractId,delta:sql<string>`sum(${chargeAdjustmentsTable.deltaILS})`}).from(chargeAdjustmentsTable).innerJoin(rentChargesTable,eq(rentChargesTable.id,chargeAdjustmentsTable.chargeId)).where(and(eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).groupBy(rentChargesTable.contractId);
  const history=await db.selectDistinct({contractId:rentChargesTable.contractId}).from(rentChargesTable);
  const historicalContracts=new Set(history.map(r=>r.contractId));
  // Approved economic amendments supersede the original recognition schedule.
  // Independently read the persisted snapshots for the reference projection.
  const plans=await db.select().from(contractPaymentPlansTable).where(eq(contractPaymentPlansTable.status,"approved"));
  const approvedPlans=new Map(plans.map(p=>[p.contractId,p]));
  const adjustmentMap=new Map(adjustments.map(a=>[a.contractId,Number(a.delta)]));
  const tenantMap=Object.fromEntries(tenants.map(t=>[t.id,t.name]));
  const unitMap=Object.fromEntries(units.map(u=>[u.id,u.unitNumber]));
  return contracts.map(c=>{
    const snapshot=approvedPlans.get(c.id)?.recognitionSnapshot;
    const periods=snapshot?snapshot.map(p=>({amountILS:p.amountILSCents/100})):contractChargeSchedule(c,c.endDate);
    const delta=adjustmentMap.get(c.id)??0;
    return {...c,hasFinancialHistory:historicalContracts.has(c.id),...(delta!==0?{adjustmentsILS:delta,netContractTotalILS:Math.round((periods.reduce((n,p)=>n+p.amountILS,0)+delta)*100)/100}:{}),displaySchedule:{count:periods.length,firstILS:periods[0]?.amountILS??null,lastILS:periods[periods.length-1]?.amountILS??null,totalILS:Math.round(periods.reduce((sum,p)=>sum+p.amountILS,0)*100)/100},rentAmount:Number(c.rentAmount),exchangeRate:Number(c.exchangeRate),rentAmountILS:Number(c.rentAmountILS),depositAmount:c.depositAmount!=null?Number(c.depositAmount):null,tenantName:tenantMap[c.tenantId]??"",unitNumber:unitMap[c.unitId]??""};
  });
}
async function oldTenants() {
  const tenants=await db.select().from(tenantsTable).orderBy(tenantsTable.name);
  const dues=await db.select({tenantId:rentChargesTable.tenantId,due:sql<string>`coalesce(sum(${rentChargesTable.amountILS} - ${rentChargesTable.allocatedILS}), 0)`}).from(rentChargesTable).where(ne(rentChargesTable.status,"cancelled")).groupBy(rentChargesTable.tenantId);
  const dueMap=Object.fromEntries(dues.map(d=>[d.tenantId,Number(d.due)]));
  return tenants.map(t=>({...t,balance:Number(t.balance),amountDueILS:dueMap[t.id]??0}));
}
let queries=0;
const original=pool.query.bind(pool);
(pool as any).query=(...args:any[])=>{queries++;return (original as any)(...args)};
const normalized=(rows:{id:number}[])=>[...rows].sort((a,b)=>a.id-b.id);
async function compare(name:string,old:()=>Promise<{id:number}[]>,next:()=>Promise<{id:number}[]>,before:number) {
  await old();await next();
  const oldTimes:number[]=[],newTimes:number[]=[];
  let count=0;
  for(let i=0;i<7;i++){
    queries=0;let start=performance.now();const a=await old();oldTimes.push(performance.now()-start);assert.equal(queries,before);
    queries=0;start=performance.now();const b=await next();newTimes.push(performance.now()-start);assert.equal(queries,1);
    // New manual payment metadata is additive; legacy contract values must
    // remain byte-for-byte equivalent to the independent reference projection, including approved economic amendments.
    const legacyProjection=b.map(row=>{const {manualPaymentSchedule,contractualBalance,...rest}=row as typeof row & {manualPaymentSchedule?:unknown;contractualBalance?:unknown};return rest;});
    assert.deepEqual(normalized(a),normalized(legacyProjection));count=a.length;
  }
  assert.ok(count>0,"CI fixture must be nonempty");
  const median=(v:number[])=>v.sort((a,b)=>a-b)[Math.floor(v.length/2)].toFixed(2);
  console.log(JSON.stringify({name,records:count,oldQueries:before,newQueries:1,oldMedianMs:median(oldTimes),newMedianMs:median(newTimes)}));
}
try {
  await compare("contracts",oldContracts,listContracts,6);
  await compare("tenants",oldTenants,listTenants,2);
  console.log("PASS: identical responses, including original/net contract values and live dues; fewer DB round trips");
} finally { (pool as any).query=original;await pool.end(); }
