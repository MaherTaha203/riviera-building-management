import { db } from "@workspace/db";
import type { RequestHandler } from "express";

type ReadTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** One committed version of the ledger and source documents for a whole report. */
export function readReport<T>(read: (tx: ReadTx) => Promise<T>): Promise<T> {
  return db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const validateReportDates: RequestHandler = (req, res, next) => {
  for (const key of ["asOf", "from", "to"]) {
    const value = req.query[key];
    if (value !== undefined && value !== "" && !validDate(value)) {
      res.status(400).json({ error: "تاريخ تقرير غير صحيح" });
      return;
    }
  }
  const { from, to } = req.query;
  if (typeof from === "string" && typeof to === "string" && from && to && from > to) {
    res.status(400).json({ error: "تاريخ البداية بعد تاريخ النهاية" });
    return;
  }
  next();
};
