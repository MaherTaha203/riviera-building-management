import { PrintExportButton } from "@/components/PrintExportButton";
import { usePrint, fmtNum } from "@/lib/print";
import { ReportTable } from "@/lib/print/documents";
import type { ExportCell } from "@/lib/export";

export function TableReportOutput({ title, filename, context, headers, rows, note }: {
  title: string; filename: string; context: string; headers: string[]; rows: ExportCell[][]; note?: string;
}) {
  const print = usePrint();
  return <PrintExportButton prints={[{ label: "طباعة التقرير", onClick: () => print(
    <><div className="print-meta">{context}</div>
      {note && <div className="print-note">{note}</div>}
      <ReportTable rows={rows} columns={headers.map((label, i) => ({
        label, render: (row: ExportCell[]) => typeof row[i] === "number" ? <span className="ltr-nums">{fmtNum(row[i])}</span> : row[i] ?? ""
      }))}/>
    </>, { title }) }]} exportSpec={{filename, headers, getRows: () => [...rows, ["النطاق: " + context], ...(note ? [[note]] : [])]}} />;
}
