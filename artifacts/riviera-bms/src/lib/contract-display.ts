export const frequencyLabel = (value: string) => ({ monthly: "شهري", quarterly: "ربع سنوي", annually: "سنوي" } as Record<string,string>)[value] ?? value;
type DisplayContract = { paymentFrequency: string; displaySchedule?: { count: number; firstILS: number | null; lastILS: number | null; totalILS: number } };
export function contractDisplay(c: DisplayContract) {
  const s = c.displaySchedule;
  const annualCount = ({ monthly: 12, quarterly: 4, annually: 1 } as Record<string,number>)[c.paymentFrequency];
  return { frequency: frequencyLabel(c.paymentFrequency), count: s?.count ?? null, first: s?.firstILS ?? null, last: s?.lastILS ?? null, total: s?.totalILS ?? null,
    annual: s && s.count > 0 && annualCount ? Math.round(s.totalILS / s.count * annualCount * 100) / 100 : null };
}
export function paymentLabel(c: DisplayContract, format: (n: number) => string) {
  const d = contractDisplay(c);
  if (d.first == null) return "—";
  return d.last != null && d.last !== d.first ? format(d.first) + " / الأخيرة " + format(d.last) : format(d.first);
}
