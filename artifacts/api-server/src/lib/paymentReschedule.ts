import { createHash } from "node:crypto";
import { db, contractsTable, contractPaymentPlansTable, contractPaymentInstallmentsTable, rentChargesTable, chargeAdjustmentsTable, financialPeriodsTable } from "@workspace/db";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { approvedPaymentSchedule, contractChargeSchedule, lockTenantReceivables } from "./receivables";
import { paymentAgreement, PaymentPlanError } from "./paymentPlanStore";
import { paymentAmountCents, validatePaymentPlan, convertPaymentPlanToILS, matchPaymentRecognition, type PaymentPlanRow, type PaymentMethod } from "./paymentPlan";
import { logAction } from "./audit";
import type { JwtPayload } from "./auth";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Row = { dueDate:string; amount:string; paymentMethod:PaymentMethod|null; carriedChargeId:number|null };
const conflict=(message:string)=>new PaymentPlanError(409,message);
const today=()=>new Date().toISOString().slice(0,10);
const cents=(n:number)=>(n/100).toFixed(2);

/** Only unissued collection installments are revised. A posted rent charge
 * keeps its identity, amount, allocation, due date and recognition slices.
 * Legacy conversion is deliberately restricted to exact ILS schedule prefixes. */
async function context(tx:Tx,contractId:number){
  const [initial]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId));
  if(!initial)throw new PaymentPlanError(404,"العقد غير موجود");
  await lockTenantReceivables(tx,initial.tenantId);
  const [contract]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId)).for("update");
  if(!contract || contract.tenantId!==initial.tenantId || contract.status!=="active")throw conflict("العقد غير نشط أو تغير سياقه");
  const agreement=paymentAgreement(contract);
  const [latest]=await tx.select().from(contractPaymentPlansTable).where(eq(contractPaymentPlansTable.contractId,contractId)).orderBy(desc(contractPaymentPlansTable.revision)).limit(1);
  const active=await approvedPaymentSchedule(tx,contract);
  const charges=await tx.select({id:rentChargesTable.id,periodStart:rentChargesTable.periodStart,periodEnd:rentChargesTable.periodEnd,dueDate:rentChargesTable.dueDate,installmentId:rentChargesTable.paymentInstallmentId,amountILS:rentChargesTable.amountILS,allocatedILS:rentChargesTable.allocatedILS,base:sql<string>`(${rentChargesTable.amountILS}-coalesce((select sum(a.delta_ils) from ${chargeAdjustmentsTable} a where a.charge_id="rent_charges"."id"),0))`}).from(rentChargesTable).where(and(eq(rentChargesTable.contractId,contractId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).orderBy(asc(rentChargesTable.id));
  if(!charges.length)throw conflict("لا توجد استحقاقات سابقة؛ استخدم جدول الدفعات المعتاد");
  const recognition=contractChargeSchedule(contract,contract.endDate).map(p=>({periodStart:p.periodStart,periodEnd:p.periodEnd,amountILSCents:Math.round(p.amountILS*100)})).filter(p=>p.amountILSCents>0);
  let rows:Row[]=[];
  let oldSlices:ReturnType<typeof matchPaymentRecognition>;
  if(active){
    const originals=await tx.select().from(contractPaymentInstallmentsTable).where(eq(contractPaymentInstallmentsTable.planId,active.plan.id)).orderBy(asc(contractPaymentInstallmentsTable.position));
    rows=originals.map((r,i)=>{
      const matches=charges.filter(c=>r.carriedChargeId!=null?c.id===r.carriedChargeId:c.installmentId===r.id);
      if(matches.length>1 || (r.carriedChargeId!=null&&!matches.length))throw conflict("تعارض في ربط الاستحقاقات التاريخية");
      const charge=matches[0];
      const item=active.installments[i];
      if(charge && (charge.dueDate!==r.dueDate||paymentAmountCents(charge.base)!==item.amountILSCents))throw conflict("الاستحقاق التاريخي لا يطابق قيمة الدفعة الأصلية");
      return {dueDate:r.dueDate,amount:r.amount,paymentMethod:r.paymentMethod,carriedChargeId:charge?.id??null};
    });
    oldSlices=active.slices.map(s=>({...s,installmentId:originals.findIndex(r=>r.id===s.installmentId)+1}));
  }else{
    if(contract.currency!=="ILS" || Number(contract.exchangeRate)!==1)throw conflict("تحويل عقد قديم بعملة أجنبية يحتاج إلى مراجعة فروق العملة");
    rows=recognition.map(p=>{
      const matched=charges.filter(c=>c.installmentId===null&&c.periodStart===p.periodStart);
      if(matched.length>1)throw conflict("استحقاقات تاريخية مكررة");
      const charge=matched[0];
      if(charge&&(charge.periodEnd!==p.periodEnd||charge.dueDate!==p.periodStart||paymentAmountCents(charge.base)!==p.amountILSCents))throw conflict("استحقاق قديم غير مطابق للجدول الأصلي؛ يلزم تدقيق محاسبي");
      return {dueDate:p.periodStart,amount:cents(p.amountILSCents),paymentMethod:null,carriedChargeId:charge?.id??null};
    });
    oldSlices=recognition.map((p,i)=>({...p,installmentId:i+1,dueDate:p.periodStart}));
  }
  if(rows.some((r,i)=>i>0&&r.dueDate<rows[i-1].dueDate))throw conflict("الجدول السابق غير مرتب زمنياً؛ يلزم مسار مراجعة خاص");
  const locked=rows.filter(r=>r.carriedChargeId!==null);
  if(locked.length!==charges.length||new Set(locked.map(r=>r.carriedChargeId)).size!==charges.length||rows.slice(0,locked.length).some(r=>r.carriedChargeId===null))throw conflict("الاستحقاقات الصادرة ليست جزءاً زمنياً متصلاً من الجدول");
  if(locked.length===rows.length)throw conflict("جميع الدفعات مولدة؛ إعادة توزيع الاستحقاقات الصادرة تحتاج إلى تسوية مستقلة");
  const minDate=[today(),locked.at(-1)?.dueDate??contract.startDate,contract.startDate].sort().at(-1)!;
  if(minDate>contract.endDate)throw conflict("انتهت مدة العقد؛ استخدم إجراء ملحق العقد");
  const [closed]=await tx.select({end:financialPeriodsTable.endDate}).from(financialPeriodsTable).where(eq(financialPeriodsTable.status,"closed")).orderBy(desc(financialPeriodsTable.endDate)).limit(1);
  const remaining=paymentAmountCents(agreement.total)-locked.reduce((n,r)=>n+paymentAmountCents(r.amount),0);
  if(remaining<=0)throw conflict("لا يوجد مبلغ غير مولد قابل لإعادة الجدولة");
  return {contract,agreement,revision:latest?.revision??0,activeRevision:active?.plan.revision??null,locked,editable:rows.slice(locked.length),remaining:cents(remaining),recognition,oldSlices,charges,minDate,closedEnd:closed?.end??null};
}
export async function getProspectiveReschedule(id:number){
  return db.transaction(async tx=>{
    const c=await context(tx,id);
    return {agreement:c.agreement,revision:c.revision,activeRevision:c.activeRevision,locked:c.locked,editable:c.editable,remaining:c.remaining,minDate:c.minDate};
  });
}
type Request={expectedRevision:number;rows:PaymentPlanRow[];reason:string;reviewToken?:string};
export async function reviewProspectiveReschedule(id:number,request:Request,user:JwtPayload,apply=false){
  return db.transaction(async tx=>{
    const c=await context(tx,id);
    if(c.revision!==request.expectedRevision)throw conflict("تغير إصدار العقد؛ أعد تحميل الجدول");
    const reason=request.reason.trim();
    if(!reason||reason.length>1000)throw new PaymentPlanError(400,"سبب إعادة الجدولة مطلوب");
    let proposed:Row[], slices:ReturnType<typeof matchPaymentRecognition>;
    try{
      if(request.rows.some(r=>r.dueDate<c.minDate))throw new Error("past date");
      const tail=validatePaymentPlan({total:c.remaining,startDate:c.minDate,endDate:c.agreement.endDate,rows:request.rows,requireComplete:true});
      proposed=[...c.locked,...tail.rows.map(r=>({dueDate:r.dueDate,amount:cents(r.amountCents),paymentMethod:r.paymentMethod??null,carriedChargeId:null})).sort((a,b)=>a.dueDate.localeCompare(b.dueDate))];
      const valid=validatePaymentPlan({...c.agreement,rows:proposed,requireComplete:true});
      const installments=convertPaymentPlanToILS(valid,c.agreement.totalILS).map((r,i)=>({...r,id:i+1}));
      slices=matchPaymentRecognition(c.recognition,installments);
    }catch{throw new PaymentPlanError(400,"يجب أن تطابق الدفعات الجديدة كامل المتبقي وأن تقع ضمن المدة المتاحة");}
    const oldFixed=c.oldSlices.filter(s=>s.installmentId<=c.locked.length);
    const newFixed=slices.filter(s=>s.installmentId<=c.locked.length);
    if(JSON.stringify(oldFixed)!==JSON.stringify(newFixed))throw conflict("التوزيع الجديد يغيّر فترات الاعتراف التاريخية؛ اختر توزيعاً آخر");
    if(c.closedEnd&&slices.some(s=>s.installmentId>c.locked.length&&s.periodStart<=c.closedEnd!))throw conflict("توجد فترات محاسبية مقفلة ضمن الدفعات غير المولدة");
    const effectiveDate=today();
    const reviewToken=createHash("sha256").update(JSON.stringify({id,revision:c.revision,active:c.activeRevision,agreement:c.agreement,recognition:c.recognition,charges:c.charges,proposed,reason,effectiveDate,closed:c.closedEnd})).digest("hex");
    const review={reviewToken,effectiveDate,reason,previousRevision:c.revision,lockedCount:c.locked.length,remaining:c.remaining,before:c.editable,after:proposed.slice(c.locked.length),currency:c.agreement.currency};
    if(!apply)return review;
    if(request.reviewToken!==reviewToken)throw conflict("تغيرت البيانات بعد المراجعة؛ أعد المعاينة قبل الاعتماد");
    await tx.update(contractPaymentPlansTable).set({status:"superseded"}).where(and(eq(contractPaymentPlansTable.contractId,id),eq(contractPaymentPlansTable.status,"approved")));
    const [plan]=await tx.insert(contractPaymentPlansTable).values({contractId:id,revision:c.revision+1,status:"approved",currency:c.agreement.currency,exchangeRate:c.agreement.exchangeRate,total:c.agreement.total,totalILS:c.agreement.totalILS,revisionReason:reason,effectiveDate,createdBy:user.userId}).returning();
    await tx.insert(contractPaymentInstallmentsTable).values(proposed.map((r,i)=>({...r,planId:plan.id,position:i+1})));
    await approvedPaymentSchedule(tx,c.contract);
    await logAction(user,"UPDATE","contract_payment_plan",plan.id,JSON.stringify({contractId:id,revision:plan.revision,review,carriedChargeIds:c.locked.map(r=>r.carriedChargeId)}),tx);
    return {...review,plan};
  });
}
