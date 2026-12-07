/** UI-only parsers. Do not replace the server's financial calculation rules. */
export function normalizeDigits(raw: string): string {
  return raw.replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x6f0))
    .replace(/٫/g, ".").replace(/٬/g, ",");
}

/** Exact nonnegative fixed-point value, or null. Reject ambiguous grouping,
 * exponent notation, excess precision and values outside the requested bound. */
export function parseDecimal(raw: string, scale: number, integerDigits = 9): bigint | null {
  if (!Number.isInteger(scale) || scale < 0 || scale > 8 ||
      !Number.isInteger(integerDigits) || integerDigits < 1 || integerDigits > 15) return null;
  const input = normalizeDigits(raw).trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(input)) return null;
  const [whole, fraction = ""] = input.replace(/,/g, "").split(".");
  if (whole.length > integerDigits || fraction.length > scale) return null;
  return BigInt(whole) * 10n ** BigInt(scale) + BigInt(fraction.padEnd(scale, "0") || "0");
}
export function fixedText(value: bigint, scale: number): string {
  const factor = 10n ** BigInt(scale);
  const abs = value < 0n ? -value : value;
  return (value < 0n ? "-" : "") + String(abs / factor) +
    (scale ? "." + String(abs % factor).padStart(scale, "0") : "");
}
/** Exact illustrative ILS cents. Authoritative conversion remains on server. */
export function previewIls(amount: string, currency: string, exchangeRate: string): bigint | null {
  const cents = parseDecimal(amount, 2);
  const rate = parseDecimal(exchangeRate, 4);
  if (cents === null || cents <= 0n || rate === null || rate <= 0n ||
      !["ILS", "USD", "JOD"].includes(currency) || (currency === "ILS" && rate !== 10000n)) return null;
  return (cents * rate + 5000n) / 10000n;
}
/** Use when the parent entity changes; never carry a child's previous ID
 * across an unrelated context. IDs remain strings, including leading zeros. */
export function reconcileSelection(value: string, options: readonly { value: string }[]): string {
  return options.some(option => option.value === value) ? value : "";
}
export function reviewedSnapshotMatches(reviewed: string | null, current: string): boolean {
  return reviewed !== null && reviewed === current;
}

export type SaveFailure = { message: string; uncertain: boolean; expired: boolean };
export function describeSaveFailure(error: unknown): SaveFailure {
  const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
  if (status === 401) return { message: "انتهت صلاحية الجلسة. يرجى تسجيل الدخول مجدداً.", uncertain: false, expired: true };
  if (status === 400 || status === 422) return { message: "رفض الخادم البيانات. راجع المدخلات قبل إعادة المحاولة.", uncertain: false, expired: false };
  if (status === 403) return { message: "لا تملك صلاحية تنفيذ العملية.", uncertain: false, expired: false };
  if (status === 409) return { message: "تعارض مع بيانات الخادم. تحقق من البيانات الأحدث قبل إعادة المحاولة.", uncertain: false, expired: false };
  if (status === 429) return { message: "طلبات كثيرة. أعد المحاولة لاحقاً.", uncertain: false, expired: false };
  return { message: "نتيجة الحفظ غير مؤكدة. أغلق النموذج وتحقق من السجل قبل أي محاولة جديدة.", uncertain: true, expired: false };
}
