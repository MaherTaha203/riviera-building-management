export function resolveGenerationRange(contract: { startDate: string; endDate: string }, input: { fromDate?: string; upToDate?: string }) {
  const validDate = (v: unknown): boolean => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v;
  const fail = () => { throw Object.assign(new Error("نطاق التوليد غير صالح؛ يجب أن يكون ضمن مدة العقد"),{status:400,expose:true}); };
  const fromDate = input.fromDate ?? contract.startDate;
  const requestedEnd = input.upToDate ?? contract.endDate;
  if (!validDate(contract.startDate) || !validDate(contract.endDate) || contract.startDate>contract.endDate || !validDate(fromDate) || !validDate(requestedEnd)) fail();
  if (input.fromDate != null && (fromDate<contract.startDate || fromDate>requestedEnd || requestedEnd>contract.endDate)) fail();
  // Preserve old end-only calls: a date before the term is a no-op, and a
  // date after the term is clamped. Explicit ranges must stay within term.
  const upToDate = requestedEnd>contract.endDate ? contract.endDate : requestedEnd;
  return {fromDate,upToDate};
}
