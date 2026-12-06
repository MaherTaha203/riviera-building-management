// Validate the supplied monetary fields without changing the existing rounding or posting rules.
export function validVoucherAmounts(amount: unknown, exchangeRate: unknown, amountILS: unknown): boolean {
  const a = Number(amount), rate = Number(exchangeRate), ils = Number(amountILS);
  if (![a, rate, ils].every(Number.isFinite) || a <= 0 || rate <= 0 || ils <= 0) return false;
  // Allow a one-agora difference from existing client rounding.
  return Math.abs(Math.round(a * rate * 100) - Math.round(ils * 100)) <= 1;
}
