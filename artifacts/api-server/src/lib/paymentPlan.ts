/**
 * CTR-04: pure contractual payment-plan validation and optional split assistance.
 * This is NOT an accrual schedule, a receipt, or a journal entry. Due dates
 * describe agreed collection dates; revenue recognition must be handled
 * separately by the accounting integration. No writes or legacy behaviour.
 */
export type PaymentAmount = number | string;
export interface PaymentPlanRow {
  dueDate: string;
  amount: PaymentAmount;
}
export interface ValidatedPaymentRow {
  dueDate: string;
  amountCents: number;
}
export interface ValidatedPaymentPlan {
  rows: ValidatedPaymentRow[];
  totalCents: number;
  scheduledCents: number;
  differenceCents: number;
  complete: boolean;
}

const MAX_ROWS = 600;
// Matches numeric(14,2) storage precision and is safely below MAX_SAFE_INTEGER.
const MAX_CENTS = 99_999_999_999_999;

export function paymentAmountCents(value: PaymentAmount): number {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error("Invalid payment amount");
  }
  const text = String(value).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
    throw new Error("Payment amounts must be non-negative with at most two decimals");
  }
  const [whole, fraction = ""] = text.split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents > MAX_CENTS) {
    throw new Error("Payment amount exceeds supported precision");
  }
  return cents;
}

function validDate(date: string): boolean {
  return typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}

/**
 * Initial agreement dates must fall within the term. A later agreed deferral
 * outside the term is a separate, audited rescheduling workflow (CTR-07).
 * Same-day instalments are allowed: persisted schedule rows need independent
 * identities rather than the due date as their primary key.
 *
 * Draft validation reports an exact difference; final approval requires a
 * complete plan. The contract amount is in its own currency, not an amount
 * inferred from the number of instalments.
 */
export function validatePaymentPlan(input: {
  total: PaymentAmount;
  startDate: string;
  endDate: string;
  rows: readonly PaymentPlanRow[];
  requireComplete?: boolean;
}): ValidatedPaymentPlan {
  const totalCents = paymentAmountCents(input.total);
  if (totalCents <= 0) throw new Error("Contract total must be positive");
  if (!validDate(input.startDate) || !validDate(input.endDate) || input.startDate > input.endDate) {
    throw new Error("Invalid contract date range");
  }
  if (!Array.isArray(input.rows) || input.rows.length > MAX_ROWS) {
    throw new Error("Invalid number of instalments");
  }
  const rows = input.rows.map(row => {
    if (!row || !validDate(row.dueDate) || row.dueDate < input.startDate || row.dueDate > input.endDate) {
      throw new Error("Payment date must be within contract term");
    }
    const amountCents = paymentAmountCents(row.amount);
    if (amountCents <= 0) throw new Error("Instalment must be positive");
    return { dueDate: row.dueDate, amountCents };
  });
  let scheduledCents = 0;
  for (const row of rows) {
    scheduledCents += row.amountCents;
    if (!Number.isSafeInteger(scheduledCents) || scheduledCents > MAX_CENTS) {
      throw new Error("Scheduled amount exceeds supported precision");
    }
  }
  const differenceCents = totalCents - scheduledCents;
  const complete = rows.length > 0 && differenceCents === 0;
  if (input.requireComplete && !complete) throw new Error("Instalments must match the full contract total");
  return { rows, totalCents, scheduledCents, differenceCents, complete };
}

/** Optional split assistance only. The operator supplies every due date. */
export function equalPaymentDraft(total: PaymentAmount, dueDates: readonly string[]): PaymentPlanRow[] {
  const cents = paymentAmountCents(total);
  if (!Array.isArray(dueDates) || dueDates.length === 0 || dueDates.length > MAX_ROWS ||
      dueDates.some(date => !validDate(date)) || cents < dueDates.length) {
    throw new Error("Invalid equal instalment draft");
  }
  const share = Math.floor(cents / dueDates.length);
  return dueDates.map((dueDate, index) => ({
    dueDate,
    amount: ((index === dueDates.length - 1 ? cents - share * (dueDates.length - 1) : share) / 100).toFixed(2),
  }));
}
