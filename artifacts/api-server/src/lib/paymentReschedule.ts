import { createHash } from "node:crypto";
import { db, contractsTable, unitsTable, contractPaymentPlansTable, contractPaymentInstallmentsTable, rentChargesTable, chargeAdjustmentsTable, financialPeriodsTable,receiptContractSettlementsTable,receiptAllocationsTable } from "@workspace/db";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { approvedPaymentSchedule, recognitionForPlan, enumerateChargePeriods, addDays, lockTenantReceivables } from "./receivables";
import { paymentAgreement, PaymentPlanError } from "./paymentPlanStore";
import { paymentAmountCents, validatePaymentPlan, convertPaymentPlanToILS, matchPaymentRecognition, type PaymentPlanRow, type PaymentDetails, type PaymentMethod, type RecognitionPeriod } from "./paymentPlan";
import { resolvePeriodForDate } from "./ledger";
import { logAction } from "./audit";
import type { JwtPayload } from "./auth";
import { readContractInstallmentChequeLinks, installmentLinkRevisionError, hasScopedReceiptHistory,hasUnresolvedInstallmentLinks } from "./paymentPlanLinks";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Row = { dueDate:string; amount:string; paymentMethod:PaymentMethod|null; paymentDetails?:PaymentDetails|null; carriedChargeId:number|null;carriedInstallmentId:number|null };
const conflict=(message:string)=>new PaymentPlanError(409,message);
const today=()=>new Date().toISOString().slice(0,10);
const cents=(n:number)=>(n/100).toFixed(2);

/** Only unissued collection installments are revised. A posted rent charge
 * keeps its identity, amount, allocation, due date and recognition slices.
 * Legacy conversion is deliberately restricted to exact ILS schedule prefixes. */
async function context(tx:Tx,contractId:number,economic=false){
  const [initial]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId));
  if(!initial)throw new PaymentPlanError(404,"العقد غير موجود");
  await lockTenantReceivables(tx,initial.tenantId);
  const [contract]=await tx.select().from(contractsTable).where(eq(contractsTable.id,contractId)).for("update");
  if(!contract || contract.tenantId!==initial.tenantId || contract.status!=="active")throw conflict("العقد غير نشط أو تغير سياقه");
  // Any linked row would acquire a new ID in the existing revision algorithm.
  // Block before preview or apply; never silently drop or rebind the cheque.
  const protectedLinks=await readContractInstallmentChequeLinks(tx,contractId);
  const scopedHistory=await hasScopedReceiptHistory(tx,contractId);
  // Preserve both issued and unissued protected identity and recognition.
  const [latest]=await tx.select().from(contractPaymentPlansTable).where(eq(contractPaymentPlansTable.contractId,contractId)).orderBy(desc(contractPaymentPlansTable.revision)).limit(1);
  const active=await approvedPaymentSchedule(tx,contract);
  const agreement=paymentAgreement(contract,active?.plan);
  if(economic&&(agreement.currency!=="ILS"||Number(agreement.exchangeRate)!==1))throw conflict("ملحق القيمة والمدة متاح حالياً لعقود الشيكل فقط");
  const charges=await tx.select({id:rentChargesTable.id,periodStart:rentChargesTable.periodStart,periodEnd:rentChargesTable.periodEnd,dueDate:rentChargesTable.dueDate,installmentId:rentChargesTable.paymentInstallmentId,amountILS:rentChargesTable.amountILS,allocatedILS:rentChargesTable.allocatedILS,base:sql<string>`(${rentChargesTable.amountILS}-coalesce((select sum(a.delta_ils) from ${chargeAdjustmentsTable} a where a.charge_id="rent_charges"."id"),0))`}).from(rentChargesTable).where(and(eq(rentChargesTable.contractId,contractId),eq(rentChargesTable.kind,"rent"),ne(rentChargesTable.status,"cancelled"))).orderBy(asc(rentChargesTable.id));
  const scopedAllocations=await tx.select({receiptId:receiptAllocationsTable.receiptVoucherId,chargeId:receiptAllocationsTable.rentChargeId,amount:receiptAllocationsTable.amountILS}).from(receiptAllocationsTable).innerJoin(receiptContractSettlementsTable,eq(receiptContractSettlementsTable.receiptVoucherId,receiptAllocationsTable.receiptVoucherId)).where(eq(receiptContractSettlementsTable.contractId,contractId)).orderBy(asc(receiptAllocationsTable.id));
  if((protectedLinks.length||scopedHistory)&&(!active||hasUnresolvedInstallmentLinks(protectedLinks,contract,active.plan.id)||protectedLinks.some(l=>l.issuedChargeId!=null&&!charges.some(c=>c.id===l.issuedChargeId))||scopedAllocations.some(a=>!charges.some(c=>c.id===a.chargeId))))throw conflict(installmentLinkRevisionError);
  if(!charges.length&&!economic&&!protectedLinks.length)throw conflict("لا توجد استحقاقات سابقة؛ استخدم جدول الدفعات المعتاد");
  const recognition=recognitionForPlan(contract,active?.plan);
  let rows:Row[]=[];
  let lastProtected=-1;
  let oldSlices:ReturnType<typeof matchPaymentRecognition>;
  if(active){
    const originals=await tx.select().from(contractPaymentInstallmentsTable).where(eq(contractPaymentInstallmentsTable.planId,active.plan.id)).orderBy(asc(contractPaymentInstallmentsTable.position));
    rows=originals.map((r,i)=>{
      const matches=charges.filter(c=>r.carriedChargeId!=null?c.id===r.carriedChargeId:c.installmentId===(r.carriedInstallmentId??r.id));
      if(matches.length>1 || (r.carriedChargeId!=null&&!matches.length))throw conflict("تعارض في ربط الاستحقاقات التاريخية");
      const charge=matches[0];
      const item=active.installments[i];
      if(charge && (charge.dueDate!==r.dueDate||paymentAmountCents(charge.base)!==item.amountILSCents))throw conflict("الاستحقاق التاريخي لا يطابق قيمة الدفعة الأصلية");
      if(charge||protectedLinks.some(l=>l.activeInstallmentId===r.id)||r.carriedInstallmentId!=null)lastProtected=i;
      return {dueDate:r.dueDate,amount:r.amount,paymentMethod:r.paymentMethod,paymentDetails:r.paymentDetails,carriedChargeId:charge?.id??null,carriedInstallmentId:charge?charge.installmentId:r.carriedInstallmentId??r.id};
    });
    oldSlices=active.slices.map(s=>({...s,installmentId:originals.findIndex(r=>r.id===s.installmentId)+1}));
  }else{
    if(contract.currency!=="ILS" || Number(contract.exchangeRate)!==1)throw conflict("تحويل عقد قديم بعملة أجنبية يحتاج إلى مراجعة فروق العملة");
    rows=recognition.map(p=>{
      const matched=charges.filter(c=>c.installmentId===null&&c.periodStart===p.periodStart);
      if(matched.length>1)throw conflict("استحقاقات تاريخية مكررة");
      const charge=matched[0];
      if(charge&&(charge.periodEnd!==p.periodEnd||charge.dueDate!==p.periodStart||paymentAmountCents(charge.base)!==p.amountILSCents))throw conflict("استحقاق قديم غير مطابق للجدول الأصلي؛ يلزم تدقيق محاسبي");
      return {dueDate:p.periodStart,amount:cents(p.amountILSCents),paymentMethod:null,carriedChargeId:charge?.id??null,carriedInstallmentId:null};
    });
    oldSlices=recognition.map((p,i)=>({...p,installmentId:i+1,dueDate:p.periodStart}));
  }
  if(rows.some((r,i)=>i>0&&r.dueDate<rows[i-1].dueDate))throw conflict("الجدول السابق غير مرتب زمنياً؛ يلزم مسار مراجعة خاص");
  const issued=rows.filter(r=>r.carriedChargeId!==null);
  if(issued.length!==charges.length||new Set(issued.map(r=>r.carriedChargeId)).size!==charges.length)throw conflict("الاستحقاقات الصادرة غير مطابقة للجدول");
  if(!active&&rows.slice(0,issued.length).some(r=>r.carriedChargeId===null))throw conflict("الاستحقاقات القديمة ليست جزءاً زمنياً متصلاً");
  const locked=rows.slice(0,active?lastProtected+1:issued.length);
  if(locked.length===rows.length&&!economic)throw conflict("جميع الدفعات مولدة؛ إعادة توزيع الاستحقاقات الصادرة تحتاج إلى تسوية مستقلة");
  const minDate=[today(),locked.at(-1)?.dueDate??contract.startDate,contract.startDate].sort().at(-1)!;
  if(minDate>contract.endDate&&!economic)throw conflict("انتهت مدة العقد؛ استخدم إجراء ملحق العقد");
  const [closed]=await tx.select({end:financialPeriodsTable.endDate}).from(financialPeriodsTable).where(eq(financialPeriodsTable.status,"closed")).orderBy(desc(financialPeriodsTable.endDate)).limit(1);
  const remaining=paymentAmountCents(agreement.total)-locked.reduce((n,r)=>n+paymentAmountCents(r.amount),0);
  if(remaining<=0&&!economic)throw conflict("لا يوجد مبلغ غير مولد قابل لإعادة الجدولة");
  return {contract,agreement,revision:latest?.revision??0,activeRevision:active?.plan.revision??null,recognitionSnapshot:active?.plan.recognitionSnapshot??null,locked,editable:rows.slice(locked.length),remaining:cents(remaining),recognition,oldSlices,charges,protectedLinks,scopedAllocations,minDate,closedEnd:closed?.end??null};
}
export async function getProspectiveReschedule(id:number,economic=false){
  return db.transaction(async tx=>{
    const c=await context(tx,id,economic);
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
      proposed=[...c.locked,...tail.rows.map(r=>({dueDate:r.dueDate,amount:cents(r.amountCents),paymentMethod:r.paymentMethod??null,paymentDetails:r.paymentDetails??null,carriedChargeId:null,carriedInstallmentId:null})).sort((a,b)=>a.dueDate.localeCompare(b.dueDate))];
      const valid=validatePaymentPlan({...c.agreement,rows:proposed,requireComplete:true});
      const installments=convertPaymentPlanToILS(valid,c.agreement.totalILS).map((r,i)=>({...r,id:i+1}));
      slices=matchPaymentRecognition(c.recognition,installments);
    }catch{throw new PaymentPlanError(400,"يجب أن تطابق الدفعات الجديدة كامل المتبقي وأن تقع ضمن المدة المتاحة");}
    const oldFixed=c.oldSlices.filter(s=>s.installmentId<=c.locked.length);
    const newFixed=slices.filter(s=>s.installmentId<=c.locked.length);
    if(JSON.stringify(oldFixed)!==JSON.stringify(newFixed))throw conflict("التوزيع الجديد يغيّر فترات الاعتراف التاريخية؛ اختر توزيعاً آخر");
    if(c.closedEnd&&slices.some(s=>s.installmentId>c.locked.length&&s.periodStart<=c.closedEnd!))throw conflict("توجد فترات محاسبية مقفلة ضمن الدفعات غير المولدة");
    const effectiveDate=today();
    const reviewToken=createHash("sha256").update(JSON.stringify({id,revision:c.revision,active:c.activeRevision,agreement:c.agreement,recognition:c.recognition,charges:c.charges,protectedLinks:c.protectedLinks,scopedAllocations:c.scopedAllocations,proposed,reason,effectiveDate,closed:c.closedEnd})).digest("hex");
    const review={reviewToken,effectiveDate,reason,previousRevision:c.revision,lockedCount:c.locked.length,remaining:c.remaining,before:c.editable,after:proposed.slice(c.locked.length),currency:c.agreement.currency};
    if(!apply)return review;
    if(request.reviewToken!==reviewToken)throw conflict("تغيرت البيانات بعد المراجعة؛ أعد المعاينة قبل الاعتماد");
    const firstNew=slices.find(s=>s.installmentId>c.locked.length);if(firstNew)await resolvePeriodForDate(tx,firstNew.periodStart);
    await tx.update(contractPaymentPlansTable).set({status:"superseded"}).where(and(eq(contractPaymentPlansTable.contractId,id),eq(contractPaymentPlansTable.status,"approved")));
    const [plan]=await tx.insert(contractPaymentPlansTable).values({contractId:id,revision:c.revision+1,status:"approved",currency:c.agreement.currency,exchangeRate:c.agreement.exchangeRate,total:c.agreement.total,totalILS:c.agreement.totalILS,revisionReason:reason,effectiveDate,recognitionSnapshot:c.recognitionSnapshot,createdBy:user.userId}).returning();
    await tx.insert(contractPaymentInstallmentsTable).values(proposed.map((r,i)=>({...r,planId:plan.id,position:i+1})));
    await approvedPaymentSchedule(tx,c.contract);
    await logAction(user,"UPDATE","contract_payment_plan",plan.id,JSON.stringify({contractId:id,revision:plan.revision,review,carriedChargeIds:c.locked.map(r=>r.carriedChargeId),carriedInstallmentIds:c.locked.map(r=>r.carriedInstallmentId)}),tx);
    return {...review,plan};
  });
}

type AmendmentRequest=Request&{effectiveDate:string;newEndDate:string;remainingAmount:string};
const validDay=(d:string)=>typeof d==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
/** Economic addendum: preserve periods touched by issued charges and all
 * periods preceding the effective date. Distribute the revised remaining
 * amount evenly over eligible recognition periods, with exact cents. */
export async function reviewEconomicAmendment(id:number,request:AmendmentRequest,user:JwtPayload,apply=false){
  return db.transaction(async tx=>{
    const c=await context(tx,id,true);
    if(c.revision!==request.expectedRevision)throw conflict("تغير الإصدار؛ أعد التحميل");
    const reason=request.reason.trim(), effectiveDate=request.effectiveDate, end=request.newEndDate;
    if(!reason||reason.length>1000||!validDay(effectiveDate)||!validDay(end)||effectiveDate<today()||effectiveDate>end||end<c.contract.endDate||end>addDays(c.contract.endDate,1827))throw new PaymentPlanError(400,"راجع تاريخ السريان والنهاية؛ لا يُقصّر العقد أو يمدد بأثر رجعي");
    if(end>c.contract.endDate&&addDays(c.contract.endDate,1)<today())throw conflict("التمديد الرجعي يحتاج إلى مراجعة منفصلة");
    await tx.select({id:unitsTable.id}).from(unitsTable).where(eq(unitsTable.id,c.contract.unitId)).for("update");
    const others=await tx.select().from(contractsTable).where(eq(contractsTable.unitId,c.contract.unitId));
    if(others.some(o=>o.id!==id&&o.status!=="terminated"&&o.startDate<=end&&o.endDate>=c.contract.startDate))throw conflict("المدة الجديدة تتداخل مع عقد آخر للوحدة");
    let remaining:number;
    try{remaining=paymentAmountCents(request.remainingAmount);}catch{throw new PaymentPlanError(400,"قيمة الدفعات المتبقية غير صالحة");}
    if(remaining<=0)throw new PaymentPlanError(400,"قيمة الدفعات المتبقية يجب أن تكون موجبة");
    const fixedSlices=c.oldSlices.filter(s=>s.installmentId<=c.locked.length);
    const frozen=new Set(fixedSlices.map(s=>s.periodStart));
    const ext=end===c.contract.endDate?[]:enumerateChargePeriods({startDate:addDays(c.contract.endDate,1),endDate:end,paymentCount:null,paymentFrequency:c.contract.paymentFrequency},end).map(p=>({...p,amountILSCents:0}));
    const recognition:RecognitionPeriod[]=[...c.recognition.map(p=>({...p})),...ext];
    const adjustable=recognition.filter(p=>p.periodStart>=effectiveDate&&!frozen.has(p.periodStart));
    if(!adjustable.length||recognition.length>600)throw conflict("لا توجد فترات غير مولدة متاحة لتعديل القيمة بعد تاريخ السريان");
    const fixedTotal=recognition.filter(p=>!adjustable.includes(p)).reduce((n,p)=>n+p.amountILSCents,0);
    const lockedTotal=c.locked.reduce((n,r)=>n+paymentAmountCents(r.amount),0);
    const total=lockedTotal+remaining;
    const distributable=total-fixedTotal;
    if(!Number.isSafeInteger(total)||distributable<adjustable.length)throw new PaymentPlanError(400,"القيمة المقترحة أقل من الفترات المثبتة أو غير صالحة");
    const share=Math.floor(distributable/adjustable.length);
    adjustable.forEach((p,i)=>{p.amountILSCents=i===adjustable.length-1?distributable-share*(adjustable.length-1):share;});
    if(recognition.some(p=>p.amountILSCents<=0))throw new PaymentPlanError(400,"يجب أن تغطي القيمة جميع فترات التمديد؛ اختر تاريخ سريان مناسباً");
    const minDate=[today(),c.contract.startDate,c.locked.at(-1)?.dueDate??c.contract.startDate].sort().at(-1)!;
    let proposed:Row[],slices:ReturnType<typeof matchPaymentRecognition>;
    try{
      const tail=validatePaymentPlan({total:cents(remaining),startDate:minDate,endDate:end,rows:request.rows,requireComplete:true});
      proposed=[...c.locked,...tail.rows.map(r=>({dueDate:r.dueDate,amount:cents(r.amountCents),paymentMethod:r.paymentMethod??null,paymentDetails:r.paymentDetails??null,carriedChargeId:null,carriedInstallmentId:null})).sort((a,b)=>a.dueDate.localeCompare(b.dueDate))];
      const valid=validatePaymentPlan({total:cents(total),startDate:c.contract.startDate,endDate:end,rows:proposed,requireComplete:true});
      slices=matchPaymentRecognition(recognition,convertPaymentPlanToILS(valid,cents(total)).map((r,i)=>({...r,id:i+1})));
    }catch{throw new PaymentPlanError(400,"يجب مطابقة مجموع الدفعات الجديدة مع كامل القيمة المتبقية");}
    if(JSON.stringify(fixedSlices)!==JSON.stringify(slices.filter(s=>s.installmentId<=c.locked.length)))throw conflict("الملحق يغير الاعتراف التاريخي؛ تم رفضه");
    const firstNew=slices.find(s=>s.installmentId>c.locked.length);
    if(c.closedEnd&&slices.some(s=>s.installmentId>c.locked.length&&s.periodStart<=c.closedEnd!))throw conflict("الملحق يتطلب ترحيلاً ضمن فترات محاسبية مقفلة");
    const reviewToken=createHash("sha256").update(JSON.stringify({id,revision:c.revision,agreement:c.agreement,oldRecognition:c.recognition,charges:c.charges,protectedLinks:c.protectedLinks,scopedAllocations:c.scopedAllocations,recognition,proposed,reason,effectiveDate,end,closed:c.closedEnd})).digest("hex");
    const review={reviewToken,effectiveDate,reason,previousRevision:c.revision,lockedCount:c.locked.length,remaining:cents(remaining),currency:"ILS",before:c.editable,after:proposed.slice(c.locked.length),previousTotal:c.agreement.total,newTotal:cents(total),previousEndDate:c.contract.endDate,newEndDate:end,recognitionBefore:c.recognition,recognitionAfter:recognition};
    if(!apply)return review;
    if(request.reviewToken!==reviewToken)throw conflict("تغيرت البيانات بعد المراجعة؛ أعد المعاينة");
    if(firstNew)await resolvePeriodForDate(tx,firstNew.periodStart);
    await tx.update(contractPaymentPlansTable).set({status:"superseded"}).where(and(eq(contractPaymentPlansTable.contractId,id),eq(contractPaymentPlansTable.status,"approved")));
    const [updated]=await tx.update(contractsTable).set({endDate:end}).where(eq(contractsTable.id,id)).returning();
    const [plan]=await tx.insert(contractPaymentPlansTable).values({contractId:id,revision:c.revision+1,status:"approved",currency:"ILS",exchangeRate:"1",total:cents(total),totalILS:cents(total),recognitionSnapshot:recognition,revisionReason:reason,effectiveDate,createdBy:user.userId}).returning();
    await tx.insert(contractPaymentInstallmentsTable).values(proposed.map((r,i)=>({...r,planId:plan.id,position:i+1})));
    await approvedPaymentSchedule(tx,updated);
    await logAction(user,"UPDATE","contract_payment_plan",plan.id,JSON.stringify({contractId:id,revision:plan.revision,kind:"economic_amendment",review,originalTerms:c.contract,carriedChargeIds:c.locked.map(r=>r.carriedChargeId),carriedInstallmentIds:c.locked.map(r=>r.carriedInstallmentId)}),tx);
    return {...review,plan};
  });
}
