import { Router } from "express";
import { db, financialPeriodsTable, financialMovementsTable } from "@workspace/db";
import { and, desc, eq, lte, gte, isNull } from "drizzle-orm";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { validateBody } from "../lib/validate";
import { CreateFinancialPeriodBody } from "@workspace/api-zod";
import { computeClosing, postClosingEntry, reverseClosingEntry } from "../lib/periodClose";

import { assertNoLaterClose, lockPeriodChanges } from "../lib/ledger";
import { readReport, validDate } from "../lib/reportRead";

const router = Router();

const shape = (p: typeof financialPeriodsTable.$inferSelect) => ({
  id: p.id, label: p.label, startDate: p.startDate, endDate: p.endDate,
  status: p.status, closedAt: p.closedAt ? new Date(p.closedAt).toISOString() : null,
  createdAt: new Date(p.createdAt).toISOString(),
});

/** List financial periods, newest first. */
router.get("/financial-periods", authMiddleware, async (_req, res): Promise<void> => {
  const rows = await db.select().from(financialPeriodsTable).orderBy(desc(financialPeriodsTable.startDate));
  res.json(rows.map(shape));
});

/** Create (open) a period. Rejects an invalid range or one overlapping another. */
router.post("/financial-periods", authMiddleware, validateBody(CreateFinancialPeriodBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const { label, startDate, endDate } = req.body;
  if (!label?.trim() || !startDate || !endDate) { res.status(400).json({ error: "Missing required fields" }); return; }
  if (!validDate(startDate) || !validDate(endDate)) { res.status(400).json({ error: "تاريخ غير صحيح" }); return; }
  if (startDate > endDate) { res.status(400).json({ error: "تاريخ البداية بعد تاريخ النهاية" }); return; }
  const result = await db.transaction(async tx => {
    await lockPeriodChanges(tx);
    const [clash] = await tx.select({ label: financialPeriodsTable.label }).from(financialPeriodsTable)
      .where(and(lte(financialPeriodsTable.startDate, endDate), gte(financialPeriodsTable.endDate, startDate))).limit(1);
    if (clash) return { clash: clash.label } as const;
    const [created] = await tx.insert(financialPeriodsTable).values({ label:label.trim(), startDate, endDate, status: "open" }).returning();
    // Metadata only: adopt existing movements within the explicitly selected range.
    // The exclusive period lock serializes this with journal posting/reversal.
    const assigned=await tx.update(financialMovementsTable).set({periodId:created.id})
      .where(and(isNull(financialMovementsTable.periodId),gte(financialMovementsTable.txnDate,startDate),lte(financialMovementsTable.txnDate,endDate)))
      .returning({id:financialMovementsTable.id});
    await logAction(user, "CREATE", "financial_period", created.id, "ربط حركات قائمة بالفترة: "+assigned.length, tx);
    return { created } as const;
  });
  if ("clash" in result) { res.status(409).json({ error: "الفترة تتداخل مع فترة قائمة «" + result.clash + "»" }); return; }
  res.status(201).json(shape(result.created));
});

/** Preview the closing entry (income/expense → retained earnings) for a period. */
router.get("/financial-periods/:id/closing-preview", authMiddleware, async (req, res): Promise<void> => {
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const result = await readReport(async tx => {
    const [p] = await tx.select().from(financialPeriodsTable).where(eq(financialPeriodsTable.id, id));
    return p ? computeClosing(tx, p) : null;
  });
  if (!result) { res.status(404).json({ error: "Not found" }); return; }
  res.json(result);
});

/**
 * Close a period: post the closing entry (zeroing income/expense into retained
 * earnings, dated the period end) THEN freeze the period. Both in one tx so the
 * closing entry itself is posted while the period is still open.
 */
router.post("/financial-periods/:id/close", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const result = await db.transaction(async (tx) => {
    await lockPeriodChanges(tx);
    const [p] = await tx.select().from(financialPeriodsTable).where(eq(financialPeriodsTable.id, id)).for("update");
    if (!p) return { notFound: true as const };
    if (p.status === "closed") return { updated: p };
    await assertNoLaterClose(tx, p.endDate);
    const reviewed=await computeClosing(tx,p);
    if(req.body?.reviewToken!==undefined&&req.body.reviewToken!==reviewed.reviewToken)return {stale:true as const};
    await postClosingEntry(tx, { id: p.id, endDate: p.endDate }, user.userId, reviewed);
    const [updated] = await tx.update(financialPeriodsTable)
      .set({ status: "closed", closedBy: user.userId, closedAt: new Date() })
      .where(eq(financialPeriodsTable.id, id)).returning();
    await logAction(user, "UPDATE", "financial_period", id, "إقفال تراكمي حتى "+p.endDate, tx);
    return { updated };
  });
  if ("notFound" in result) { res.status(404).json({ error: "Not found" }); return; }
  if ("stale" in result) {res.status(409).json({error:"تغير قيد الإقفال منذ المراجعة؛ أعد عرض المعاينة"});return;}
  res.json(shape(result.updated!));
});

/** Reopen a closed period: unfreeze it THEN reverse its closing entry. */
router.post("/financial-periods/:id/reopen", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const result = await db.transaction(async (tx) => {
    await lockPeriodChanges(tx);
    const [p] = await tx.select().from(financialPeriodsTable).where(eq(financialPeriodsTable.id, id)).for("update");
    if (!p) return { notFound: true as const };
    if (p.status === "open") return { updated: p };
    await assertNoLaterClose(tx, p.endDate);
    const [updated] = await tx.update(financialPeriodsTable)
      .set({ status: "open", closedBy: null, closedAt: null })
      .where(eq(financialPeriodsTable.id, id)).returning();
    if (!updated) return { notFound: true as const };
    await reverseClosingEntry(tx, id, user.userId); // period is now open → reversal (dated end) allowed
    await logAction(user, "UPDATE", "financial_period", id, "إعادة فتح الفترة وعكس قيد الإقفال", tx);
    return { updated };
  });
  if ("notFound" in result) { res.status(404).json({ error: "Not found" }); return; }
  res.json(shape(result.updated!));
});

export default router;
