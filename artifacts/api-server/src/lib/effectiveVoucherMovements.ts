/**
 * Operational statements omit only proven, same-date, exact voucher
 * correction pairs. The append-only ledger and audit/corrections reports
 * are NOT modified. A replacement voucher posting is not part of the pair.
 * Other movement kinds (including cheque returns and transfers) remain
 * visible, as do unmatched or cross-date corrections.
 */
type VoucherMovement = {
  id: number; reversesId: number | null; sourceType: string;
  sourceId: number | null; accountId: number; txnDate: string;
  amountILS: string | number; direction: string; status: string;
};
export function effectiveVoucherMovements<T extends VoucherMovement>(rows: readonly T[]): T[] {
  const byId = new Map(rows.map(row => [row.id,row]));
  const counts = new Map<number,number>();
  for (const row of rows) if(row.reversesId !== null) counts.set(row.reversesId,(counts.get(row.reversesId)??0)+1);
  const omitted = new Set<number>();
  for (const reversal of rows) {
    if (reversal.reversesId === null || counts.get(reversal.reversesId)!==1) continue;
    const original = byId.get(reversal.reversesId);
    if (!original || original.id===reversal.id || original.reversesId!==null ||
        original.status!=="posted" || reversal.status!=="posted" ||
        !["receipt","payment"].includes(original.sourceType) || original.sourceType!==reversal.sourceType ||
        original.sourceId===null || original.sourceId!==reversal.sourceId ||
        original.accountId!==reversal.accountId || original.txnDate!==reversal.txnDate ||
        !["credit","debit"].includes(original.direction) || !["credit","debit"].includes(reversal.direction) ||
        original.direction===reversal.direction ||
        Number(original.amountILS)<=0 || !Number.isFinite(Number(original.amountILS)) ||
        Number(original.amountILS)!==Number(reversal.amountILS)) continue;
    omitted.add(original.id); omitted.add(reversal.id);
  }
  return rows.filter(row=>!omitted.has(row.id));
}
