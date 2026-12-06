import { Fragment } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Printer, ChevronDown, FileSpreadsheet, FileDown } from "lucide-react";
import { downloadCsv, downloadXlsx, type ExportCell } from "@/lib/export";

export interface PrintAction {
  label: string;
  onClick: () => void;
}

export interface ExportSpec {
  label?: string;
  filename: string;
  headers: string[];
  getRows: () => ExportCell[][];
}

/**
 * The single unified Print / Export button (approved design — Diwan pattern).
 * One navy button per page; the menu carries every print action plus Excel
 * and CSV export. Separate Print/Excel buttons are no longer allowed.
 */
export function PrintExportButton({ prints = [], exportSpec, exportSpecs = [], disabled = false }: { prints?: PrintAction[]; exportSpec?: ExportSpec; exportSpecs?: ExportSpec[]; disabled?: boolean }) {
  const specs = [...(exportSpec ? [exportSpec] : []), ...exportSpecs];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" disabled={disabled} className="flex items-center gap-2 no-print" data-print-export>
          <Printer size={15} />
          <span>طباعة / تصدير</span>
          <ChevronDown size={13} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[180px]">
        {prints.map((p, i) => (
          <DropdownMenuItem key={i} disabled={disabled} onClick={p.onClick} className="gap-2">
            <Printer size={14} className="text-muted-foreground" />
            <span>{p.label}</span>
          </DropdownMenuItem>
        ))}
        {specs.map(spec => (
          <Fragment key={spec.filename}>
            <DropdownMenuItem disabled={disabled} onClick={() => downloadXlsx(spec.filename, spec.headers, spec.getRows())} className="gap-2">
              <FileSpreadsheet size={14} className="text-muted-foreground" />
              <span>{spec.label ? `${spec.label} — ` : ""}Excel (.xlsx)</span>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={disabled} onClick={() => downloadCsv(spec.filename, spec.headers, spec.getRows())} className="gap-2">
              <FileDown size={14} className="text-muted-foreground" />
              <span>{spec.label ? `${spec.label} — ` : ""}CSV (.csv)</span>
            </DropdownMenuItem>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
