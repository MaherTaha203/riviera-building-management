// ---------------------------------------------------------------------------
// Shared table export (V1.1 §6) — one implementation reused by every page.
// Produces an Excel-compatible CSV (UTF-8 BOM so Arabic opens correctly in
// Excel) and downloads it client-side. PDF export goes through the existing
// unified print flow (Print → Save as PDF) — no duplicate mechanism.
// ---------------------------------------------------------------------------

export type ExportCell = string | number | null | undefined;

function csvEscape(v: ExportCell): string {
  // Text beginning with a spreadsheet formula marker must not execute when opened.
  const raw = v == null ? "" : String(v);
  const s = typeof v === "string" && /^[\s\uFEFF]*[=+@-]/.test(raw) ? "\u0027" + raw : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function downloadCsv(filename: string, headers: string[], rows: ExportCell[][], opts?: { bom?: boolean }): void {
  const lines = [headers, ...rows].map(r => r.map(csvEscape).join(","));
  // BOM (default) → Excel detects UTF-8 and renders Arabic correctly.
  // Plain CSV (bom:false) → clean UTF-8 for other tools.
  const prefix = opts?.bom === false ? "" : "﻿";
  const blob = new Blob([prefix + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
