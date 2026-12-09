export const frequencyLabel = (value: string) => ({ monthly: "شهري", quarterly: "ربع سنوي", annually: "سنوي" } as Record<string,string>)[value] ?? value;
type DisplayContract = { startDate?: string; endDate?: string; paymentFrequency: string; displaySchedule?: { count: number; firstILS: number | null; lastILS: number | null; totalILS: number }; manualPaymentSchedule?: { count: number; firstILS: number; lastILS: number; totalILS: number; uniform: boolean } };
// Contract end dates are inclusive. Normalize using actual calendar months,
 // never the frequency or the number of installments.
export function annualEquivalent(total: number | null, startDate?: string, endDate?: string): number | null {
  if (total == null || !Number.isFinite(total) || !startDate || !endDate) return null;
  const start = new Date(startDate + "T00:00:00Z");
  const end = new Date(endDate + "T00:00:00Z");
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) return null;
  end.setUTCDate(end.getUTCDate() + 1);
  const atMonth = (n: number) => {
    const first = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + n, 1));
    const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    first.setUTCDate(Math.min(start.getUTCDate(), last));
    return first;
  };
  let months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  if (atMonth(months) > end) months--;
  const anchor = atMonth(months), next = atMonth(months + 1);
  const duration = months + (end.getTime() - anchor.getTime()) / (next.getTime() - anchor.getTime());
  return duration > 0 ? Math.round(total * 12 / duration * 100) / 100 : null;
}
export function contractDisplay(c: DisplayContract) {
  const s = c.displaySchedule;
  const m = c.manualPaymentSchedule;
  return { frequency: m ? "جدول مخصص" : frequencyLabel(c.paymentFrequency), count: m?.count ?? s?.count ?? null, first: m?.firstILS ?? s?.firstILS ?? null, last: m?.lastILS ?? s?.lastILS ?? null, total: m?.totalILS ?? s?.totalILS ?? null,
    annual: annualEquivalent(m?.totalILS ?? s?.totalILS ?? null, c.startDate, c.endDate) };
}
export function paymentLabel(c: DisplayContract, format: (n: number) => string) {
  const d = contractDisplay(c);
  if (c.manualPaymentSchedule && !c.manualPaymentSchedule.uniform) return "متفاوتة — راجع الجدول";
  if (d.first == null) return "—";
  return d.last != null && d.last !== d.first ? format(d.first) + " / الأخيرة " + format(d.last) : format(d.first);
}
