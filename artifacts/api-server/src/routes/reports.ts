// ---------------------------------------------------------------------------
// Financial reports (Phase 2) — read-only endpoints over the double-entry ledger.
//   GET /reports/trial-balance?asOf=YYYY-MM-DD  → per-account debit/credit + totals
// ---------------------------------------------------------------------------
import { Router } from "express";
import { db } from "@workspace/db";
import { readReport, validateReportDates } from "../lib/reportRead";
import { authMiddleware } from "../lib/auth";
import { trialBalance, incomeStatement, balanceSheet, accountLedger, agingReport, auditMovements, corrections } from "../lib/reports";

const router = Router();

router.use("/reports", validateReportDates);
const dateParam = (value: unknown) => typeof value === "string" && value ? value : undefined;

/** Trial balance: every account's balance in standard debit/credit columns. */
router.get("/reports/trial-balance", authMiddleware, async (req, res): Promise<void> => {
  res.json(await readReport(tx => trialBalance(tx, dateParam(req.query.asOf))));
});

/** Income statement (revenue − expenses) over an optional [from, to] window. */
router.get("/reports/income-statement", authMiddleware, async (req, res): Promise<void> => {
  res.json(await readReport(tx => incomeStatement(tx, dateParam(req.query.from), dateParam(req.query.to))));
});

/** Balance sheet as of a date (assets = liabilities + equity + net income). */
router.get("/reports/balance-sheet", authMiddleware, async (req, res): Promise<void> => {
  res.json(await readReport(tx => balanceSheet(tx, dateParam(req.query.asOf))));
});

/** Statement of one account: its movements with a running balance. */
router.get("/reports/account-ledger", authMiddleware, async (req, res): Promise<void> => {
  const accountId = parseInt(req.query.accountId as string, 10);
  if (!accountId) { res.status(400).json({ error: "accountId is required" }); return; }
  const result = await readReport(tx => accountLedger(tx, accountId, dateParam(req.query.from), dateParam(req.query.to)));
  if (!result) { res.status(404).json({ error: "Account not found" }); return; }
  res.json(result);
});

/** Receivables aging: per-tenant outstanding charges bucketed by days overdue. */
router.get("/reports/aging", authMiddleware, async (req, res): Promise<void> => {
  res.json(await readReport(tx => agingReport(tx, dateParam(req.query.asOf))));
});

/** Audit trail: raw ledger movements (who/when/why), newest first. */
router.get("/reports/audit-trail", authMiddleware, async (req, res): Promise<void> => {
  const accountId = req.query.accountId ? parseInt(req.query.accountId as string, 10) : undefined;
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
  const sourceType = typeof req.query.sourceType === "string" ? req.query.sourceType : undefined;
  res.json(await auditMovements(db, {
    from: dateParam(req.query.from), to: dateParam(req.query.to),
    accountId: accountId || undefined, sourceType, limit,
  }));
});

/** Corrections log: every reversal movement with the original it offsets. */
router.get("/reports/corrections", authMiddleware, async (req, res): Promise<void> => {
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
  res.json(await corrections(db, limit ?? 200));
});

export default router;
