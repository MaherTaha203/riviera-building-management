import {reviewScopedCredits,applyScopedCredit,releaseScopedCredit,reserveScopedCredit} from "../lib/scopedCreditService";
import {createScopedReceipt} from "../lib/scopedReceiptService";
import {validDate} from "../lib/reportRead";
import { Router } from "express";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { PaymentPlanError, readPaymentPlans, savePaymentPlanDraft, approvePaymentPlan } from "../lib/paymentPlanStore";
import { getProspectiveReschedule, reviewProspectiveReschedule, reviewEconomicAmendment } from "../lib/paymentReschedule";
import type { PaymentPlanRow } from "../lib/paymentPlan";
import { linkInstallmentCheque } from "../lib/installmentChequeLinkService";

import {reviewLegacyClearedCheque} from "../lib/legacyChequeAdoption";
const router = Router();

function contractIdOf(value: unknown): number | null {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id <= 2147483647 ? id : null;
}

router.get("/contracts/:id/payment-plans", authMiddleware, async (req, res): Promise<void> => {
  const id = contractIdOf(req.params.id);
  if (id === null) { res.status(400).json({ error: "رقم العقد غير صالح" }); return; }
  try { res.json(await readPaymentPlans(id)); }
  catch (error) {
    if (error instanceof PaymentPlanError) { res.status(error.status).json({ error: error.message }); return; }
    throw error;
  }
});

router.post(["/contracts/:id/payment-plans/draft","/contracts/:id/payment-plans/replace"], authMiddleware, async (req, res): Promise<void> => {
  const id = contractIdOf(req.params.id);
  const body = req.body;
  if (id === null || !body || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 ||
      body.expectedRevision >= 2147483647 || !Array.isArray(body.rows) || body.rows.length > 600 ||
      body.rows.some((row: unknown) => !row || typeof row !== "object" ||
        typeof (row as PaymentPlanRow).dueDate !== "string" ||
        !["string", "number"].includes(typeof (row as PaymentPlanRow).amount))) {
    res.status(400).json({ error: "بيانات جدول الدفعات غير صالحة" }); return;
  }
  const user = (req as typeof req & {user: JwtPayload}).user;
  try { res.status(201).json(await savePaymentPlanDraft(id, body.rows, body.expectedRevision, user,req.path.endsWith("/replace"))); }
  catch (error) {
    if (error instanceof PaymentPlanError) { res.status(error.status).json({ error: error.message }); return; }
    throw error;
  }
});

router.post("/contracts/:id/payment-plans/approve", authMiddleware, async (req,res): Promise<void> => {
  const id=contractIdOf(req.params.id);
  const revision=req.body?.expectedRevision;
  if(id===null || !Number.isSafeInteger(revision) || revision<=0) {
    res.status(400).json({error:"رقم إصدار الجدول غير صالح"}); return;
  }
  const user=(req as typeof req & {user:JwtPayload}).user;
  try { res.json(await approvePaymentPlan(id,revision,user)); }
  catch(error) {
    if(error instanceof PaymentPlanError){res.status(error.status).json({error:error.message});return;}
    throw error;
  }
});

router.get("/contracts/:id/payment-plans/reschedule",authMiddleware,async(req,res):Promise<void>=>{
  const id=contractIdOf(req.params.id);
  if(id===null){res.status(400).json({error:"رقم العقد غير صالح"});return;}
  try{res.json(await getProspectiveReschedule(id));}catch(e){if(e instanceof PaymentPlanError){res.status(e.status).json({error:e.message});return;}throw e;}
});
for(const apply of [false,true]){
  router.post("/contracts/:id/payment-plans/reschedule/"+(apply?"apply":"preview"),authMiddleware,async(req,res):Promise<void>=>{
    const id=contractIdOf(req.params.id), body=req.body;
    if(id===null||!body||!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0||body.expectedRevision>=2147483647||typeof body.reason!=="string"||!body.reason.trim()||body.reason.length>1000||!Array.isArray(body.rows)||body.rows.length>600||body.rows.some((r:unknown)=>!r||typeof r!=="object"||typeof (r as PaymentPlanRow).dueDate!=="string"||!["string","number"].includes(typeof (r as PaymentPlanRow).amount))||(apply&&(typeof body.reviewToken!=="string"||!(/^[a-f0-9]{64}$/).test(body.reviewToken)))){res.status(400).json({error:"بيانات إعادة الجدولة غير صالحة"});return;}
    try{res.json(await reviewProspectiveReschedule(id,body,(req as typeof req&{user:JwtPayload}).user,apply));}catch(e){if(e instanceof PaymentPlanError){res.status(e.status).json({error:e.message});return;}throw e;}
  });
}

router.get("/contracts/:id/payment-plans/amendment",authMiddleware,async(req,res):Promise<void>=>{
  const id=contractIdOf(req.params.id);
  if(id===null){res.status(400).json({error:"رقم العقد غير صالح"});return;}
  try{res.json(await getProspectiveReschedule(id,true));}catch(e){if(e instanceof PaymentPlanError){res.status(e.status).json({error:e.message});return;}throw e;}
});
for(const apply of [false,true]){
  router.post("/contracts/:id/payment-plans/amendment/"+(apply?"apply":"preview"),authMiddleware,async(req,res):Promise<void>=>{
    const id=contractIdOf(req.params.id), b=req.body;
    if(id===null||!b||!Number.isSafeInteger(b.expectedRevision)||b.expectedRevision<0||b.expectedRevision>=2147483647||typeof b.reason!=="string"||!b.reason.trim()||b.reason.length>1000||typeof b.remainingAmount!=="string"||typeof b.effectiveDate!=="string"||typeof b.newEndDate!=="string"||!Array.isArray(b.rows)||b.rows.length>600||b.rows.some((r:unknown)=>!r||typeof r!=="object"||typeof (r as PaymentPlanRow).dueDate!=="string"||!["string","number"].includes(typeof (r as PaymentPlanRow).amount))||(apply&&(typeof b.reviewToken!=="string"||!(/^[a-f0-9]{64}$/).test(b.reviewToken)))){res.status(400).json({error:"بيانات الملحق غير صالحة"});return;}
    try{res.json(await reviewEconomicAmendment(id,b,(req as typeof req&{user:JwtPayload}).user,apply));}catch(e){if(e instanceof PaymentPlanError){res.status(e.status).json({error:e.message});return;}throw e;}
  });
}
// Explicit identity link; never derives a match from dates or numbers.
router.post("/contracts/:id/payment-plans/link-cheque",authMiddleware,async(req,res):Promise<void>=>{
  const id=contractIdOf(req.params.id), b=req.body;
  const positive=(v:unknown)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0&&v<=2147483647;
  if(id===null||!b||!positive(b.chequeId)||!positive(b.receiptVoucherId)||!positive(b.installmentId)||!positive(b.expectedActiveRevision)||(b.replacesChequeId!=null&&!positive(b.replacesChequeId))||(b.agreedContractCents!=null&&(!Number.isSafeInteger(b.agreedContractCents)||b.agreedContractCents<=0||b.agreedContractCents>99_999_999_999_999))||typeof b.reason!=="string"||!b.reason.trim()||b.reason.length>1000){
    res.status(400).json({error:"حدد الشيك والسند والدفعة والإصدار وسبب الربط"});return;
  }
  try{
    const result=await linkInstallmentCheque(id,{chequeId:b.chequeId,receiptVoucherId:b.receiptVoucherId,installmentId:b.installmentId,expectedActiveRevision:b.expectedActiveRevision,agreedContractCents:b.agreedContractCents??null,replacesChequeId:b.replacesChequeId??null,reason:b.reason.trim()},(req as typeof req&{user:JwtPayload}).user);
    res.status(result.created?201:200).json(result);
  }catch(e){if(e instanceof PaymentPlanError){res.status(e.status).json({error:e.message});return;}throw e;}
});
router.post("/contracts/:id/payment-plans/collect-direct",authMiddleware,async(req,res):Promise<void>=>{
 const id=contractIdOf(req.params.id),b=req.body;
 const positive=(v:unknown,max:number)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0&&v<=max;
 if(id===null||!b||!positive(b.installmentId,2147483647)||!positive(b.expectedActiveRevision,2147483647)||!validDate(b.date)||b.date>new Date().toISOString().slice(0,10)||!["ILS","USD","JOD"].includes(b.currency)||!positive(b.nominalCents,99_999_999_999_999)||!positive(b.bookedCents,99_999_999_999_999)||!["cash","bank_transfer"].includes(b.method)||(b.method==="cash"?b.bankAccountId!=null:!positive(b.bankAccountId,2147483647))||typeof b.requestKey!=="string"||!b.requestKey.trim()||b.requestKey.length>120||typeof b.reason!=="string"||!b.reason.trim()||b.reason.length>1000){res.status(400).json({error:"بيانات الدفعة المباشرة غير صالحة"});return;}
 const result=await createScopedReceipt(id,{installmentId:b.installmentId,expectedActiveRevision:b.expectedActiveRevision,date:b.date,currency:b.currency,nominalCents:b.nominalCents,bookedCents:b.bookedCents,method:b.method,bankAccountId:b.bankAccountId??null,requestKey:b.requestKey.trim(),reason:b.reason.trim()},(req as typeof req&{user:JwtPayload}).user);
 res.status(result.created?201:200).json(result);
});
router.get("/contracts/:id/payment-plans/credit-review",authMiddleware,async(req,res):Promise<void>=>{
 const id=contractIdOf(req.params.id);if(id===null){res.status(400).json({error:"رقم العقد غير صالح"});return;}res.json(await reviewScopedCredits(id));
});
router.post("/contracts/:id/payment-plans/apply-credit",authMiddleware,async(req,res):Promise<void>=>{
 const id=contractIdOf(req.params.id),b=req.body;const positive=(v:unknown,max:number)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0&&v<=max;
 if(id===null||!b||!positive(b.receiptVoucherId,2147483647)||!positive(b.installmentId,2147483647)||!positive(b.expectedActiveRevision,2147483647)||!positive(b.expectedAvailableCents,99_999_999_999_999)||!positive(b.amountCents,99_999_999_999_999)||!validDate(b.date)||b.date>new Date().toISOString().slice(0,10)||typeof b.requestKey!=="string"||!b.requestKey.trim()||b.requestKey.length>120||typeof b.reason!=="string"||!b.reason.trim()||b.reason.length>1000){res.status(400).json({error:"بيانات تخصيص الرصيد غير صالحة"});return;}
 const result=await applyScopedCredit(id,{receiptVoucherId:b.receiptVoucherId,installmentId:b.installmentId,expectedActiveRevision:b.expectedActiveRevision,expectedAvailableCents:b.expectedAvailableCents,amountCents:b.amountCents,date:b.date,requestKey:b.requestKey.trim(),reason:b.reason.trim()},(req as typeof req&{user:JwtPayload}).user);res.status(result.alreadyApplied?200:201).json(result);
});
router.post("/contracts/:id/payment-plans/release-credit",authMiddleware,async(req,res):Promise<void>=>{
 const id=contractIdOf(req.params.id),b=req.body;
 const positive=(v:unknown,max:number)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0&&v<=max;
 if(id===null||!b||!positive(b.receiptVoucherId,2147483647)||!positive(b.applicationId,2147483647)||!positive(b.expectedActiveRevision,2147483647)||!Number.isSafeInteger(b.expectedAvailableCents)||b.expectedAvailableCents<0||b.expectedAvailableCents>99_999_999_999_999||!validDate(b.date)||b.date>new Date().toISOString().slice(0,10)||typeof b.requestKey!=="string"||!b.requestKey.trim()||b.requestKey.length>120||typeof b.reason!=="string"||!b.reason.trim()||b.reason.length>1000){res.status(400).json({error:"بيانات تحرير التخصيص غير صالحة"});return;}
 const result=await releaseScopedCredit(id,{receiptVoucherId:b.receiptVoucherId,applicationId:b.applicationId,expectedActiveRevision:b.expectedActiveRevision,expectedAvailableCents:b.expectedAvailableCents,date:b.date,requestKey:b.requestKey.trim(),reason:b.reason.trim()},(req as typeof req&{user:JwtPayload}).user);
 res.status(result.alreadyReleased?200:201).json(result);
});
router.post("/contracts/:id/payment-plans/reserve-credit",authMiddleware,async(req,res):Promise<void>=>{
 const id=contractIdOf(req.params.id),b=req.body;
 if(id===null||!b||!Number.isSafeInteger(b.receiptVoucherId)||b.receiptVoucherId<=0||b.receiptVoucherId>2147483647||!Number.isSafeInteger(b.expectedAvailableCents)||b.expectedAvailableCents<=0||b.expectedAvailableCents>99_999_999_999_999||!validDate(b.date)||b.date>new Date().toISOString().slice(0,10)||typeof b.requestKey!=="string"||!b.requestKey.trim()||b.requestKey.length>120||typeof b.reason!=="string"||!b.reason.trim()||b.reason.length>1000){res.status(400).json({error:"بيانات حجز الرصيد غير صالحة"});return;}
 const result=await reserveScopedCredit(id,{receiptVoucherId:b.receiptVoucherId,expectedAvailableCents:b.expectedAvailableCents,date:b.date,requestKey:b.requestKey.trim(),reason:b.reason.trim()},(req as typeof req&{user:JwtPayload}).user);
 res.status(result.alreadyReserved?200:201).json(result);
});
for(const apply of [false,true]){
 router.post("/contracts/:id/payment-plans/adopt-cleared/"+(apply?"apply":"preview"),authMiddleware,async(req,res):Promise<void>=>{
  const id=contractIdOf(req.params.id),b=req.body;
  const positive=(v:unknown,max:number)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0&&v<=max;
  if(id===null||!b||!positive(b.chequeId,2147483647)||!positive(b.receiptVoucherId,2147483647)||!positive(b.installmentId,2147483647)||!positive(b.expectedActiveRevision,2147483647)||!positive(b.bankAccountId,2147483647)||!positive(b.actualBookedCents,99_999_999_999_999)||!validDate(b.collectionDate)||b.collectionDate>new Date().toISOString().slice(0,10)||(b.agreedContractCents!=null&&!positive(b.agreedContractCents,99_999_999_999_999))||typeof b.reason!=="string"||!b.reason.trim()||b.reason.length>1000||(apply&&(typeof b.reviewToken!=="string"||!(/^[a-f0-9]{64}$/.test(b.reviewToken))))){res.status(400).json({error:"بيانات المصالحة التاريخية غير صالحة"});return;}
  const result=await reviewLegacyClearedCheque(id,{chequeId:b.chequeId,receiptVoucherId:b.receiptVoucherId,installmentId:b.installmentId,expectedActiveRevision:b.expectedActiveRevision,bankAccountId:b.bankAccountId,actualBookedCents:b.actualBookedCents,collectionDate:b.collectionDate,agreedContractCents:b.agreedContractCents??null,reason:b.reason.trim(),reviewToken:apply?b.reviewToken:undefined},(req as typeof req&{user:JwtPayload}).user,apply);
  res.json(result);
 });
}
export default router;
