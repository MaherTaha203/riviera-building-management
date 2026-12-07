import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { reviewedSnapshotMatches } from "@/lib/form-values";

/** Caller captures the reviewed payload and supplies the current payload.
 * Revalidation and server-side idempotency belong to each financial workflow. */
export function ReviewPanel({ rows, snapshot, current, onEdit, onConfirm, pending = false, warning }: {
  rows: { label: string; value: ReactNode }[]; snapshot: string | null; current: string;
  onEdit: () => void; onConfirm: () => void; pending?: boolean; warning?: ReactNode;
}) {
  if (snapshot === null) return null;
  const matches = reviewedSnapshotMatches(snapshot, current);
  return <section aria-label="مراجعة العملية" className="grid gap-2 rounded-md border p-3">
    <h3 className="font-semibold text-sm">راجع العملية قبل التنفيذ</h3>
    <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2 text-sm">
      {rows.map((row, i) => <div className="contents" key={i}><dt className="text-muted-foreground">{row.label}</dt><dd className="break-words">{row.value}</dd></div>)}
    </dl>
    {warning && <p className="text-sm text-amber-700 dark:text-amber-300">{warning}</p>}
    {!matches && <p role="alert" className="text-sm text-destructive">تغيرت المدخلات؛ أعد المراجعة.</p>}
    <div className="flex gap-2">
      <Button type="button" variant="outline" disabled={pending} onClick={onEdit}>تعديل</Button>
      <Button type="button" disabled={pending || !matches} onClick={() => { if (matches) onConfirm(); }}>تأكيد التنفيذ</Button>
    </div>
  </section>;
}
