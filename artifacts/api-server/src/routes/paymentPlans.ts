import { Router } from "express";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { PaymentPlanError, readPaymentPlans, savePaymentPlanDraft, approvePaymentPlan } from "../lib/paymentPlanStore";
import { getProspectiveReschedule, reviewProspectiveReschedule, reviewEconomicAmendment } from "../lib/paymentReschedule";
import type { PaymentPlanRow } from "../lib/paymentPlan";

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
export default router;
