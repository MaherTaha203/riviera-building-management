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
  const s = typeof v === "string" && /^(?:[\t\r\n]|[\s\uFEFF]*[=+@\-＝＋－＠])/.test(raw) ? "\u0027" + raw : raw;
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

// Minimal standards-based OOXML workbook: ZIP store, inline strings, numeric
// cells. No formula elements, no external links, no runtime dependency.
export function buildXlsx(headers: string[], rows: ExportCell[][]): Uint8Array {
  const enc = new TextEncoder();
  const xml = (s: string) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "").replace(/_x[0-9a-fA-F]{4}_/g, m => "_x005F_" + m.slice(1)).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const col = (n: number) => { let s = ""; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
  if (rows.length >= 1048576 || Math.max(headers.length, ...rows.slice(0, 1).map(r => r.length)) > 16384 || rows.some(r => r.length > 16384)) throw new Error("Excel worksheet limit exceeded");
  const sheet = [headers, ...rows].map((row, i) => '<row r="' + (i+1) + '">' + row.map((v,j) => {
    const ref = col(j)+(i+1);
    if (v == null) return "";
    if (typeof v === "number" && Number.isFinite(v)) return '<c r="'+ref+'"><v>'+v+'</v></c>';
    const t = String(v);
    if(t.length > 32767) throw new Error("Excel cell text limit exceeded");
    return '<c r="'+ref+'" t="inlineStr"><is><t xml:space="preserve">'+xml(t)+'</t></is></c>';
  }).join("") + "</row>").join("");
  const files: [string,string][] = [
    ["[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ["_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ["xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ["xl/_rels/workbook.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ["xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0" rightToLeft="1"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>'+sheet+'</sheetData></worksheet>'],
  ];
  const chunks: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0, centralSize = 0;
  const crc32 = (data: Uint8Array) => { let c = -1; for(const b of data){ c ^= b; for(let j=0;j<8;j++) c=(c>>>1)^((c&1)?0xedb88320:0); } return (c^-1)>>>0; };
  for(const [name, content] of files){
    const n=enc.encode(name), data=enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+content), crc=crc32(data);
    const local=new Uint8Array(30+n.length), l=new DataView(local.buffer);
    l.setUint32(0,0x04034b50,true); l.setUint16(4,20,true); l.setUint16(12,33,true); l.setUint32(14,crc,true); l.setUint32(18,data.length,true); l.setUint32(22,data.length,true); l.setUint16(26,n.length,true); local.set(n,30);
    const entry=new Uint8Array(46+n.length), e=new DataView(entry.buffer);
    e.setUint32(0,0x02014b50,true); e.setUint16(4,20,true); e.setUint16(6,20,true); e.setUint16(14,33,true); e.setUint32(16,crc,true); e.setUint32(20,data.length,true); e.setUint32(24,data.length,true); e.setUint16(28,n.length,true); e.setUint32(42,offset,true); entry.set(n,46);
    chunks.push(local,data); central.push(entry); offset+=local.length+data.length; centralSize+=entry.length;
  }
  if(offset+centralSize+22>=0xffffffff) throw new Error("Workbook too large");
  const end=new Uint8Array(22), e=new DataView(end.buffer);
  e.setUint32(0,0x06054b50,true); e.setUint16(8,files.length,true); e.setUint16(10,files.length,true); e.setUint32(12,centralSize,true); e.setUint32(16,offset,true);
  const out=new Uint8Array(offset+centralSize+22); let pos=0; for(const part of [...chunks,...central,end]){out.set(part,pos);pos+=part.length;} return out;
}

export function downloadXlsx(filename: string, headers: string[], rows: ExportCell[][]): void {
  const bytes = buildXlsx(headers, rows);
  const blob = new Blob([new Uint8Array(bytes).buffer], {type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href=url; a.download=filename.replace(/\.(csv|xlsx)$/i,"")+".xlsx";
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(url),1000);
}
