/**
 * CTR-04: pure contractual payment-plan validation and optional split assistance.
 * This is NOT an accrual schedule, a receipt, or a journal entry. Due dates
 * describe agreed collection dates; revenue recognition must be handled
 * separately by the accounting integration. No writes or legacy behaviour.
 */
export type PaymentAmount = number | string;
export const PAYMENT_METHODS = ["cash","cheque","bank_transfer","other"] as const;
export type PaymentMethod = typeof PAYMENT_METHODS[number];
export type PaymentDetails = {note?:string;parts?:Array<{method:PaymentMethod;amount:string;note?:string}>};
export interface PaymentPlanRow {
  dueDate: string;
  amount: PaymentAmount;
  paymentMethod?: PaymentMethod | null;
  paymentDetails?: PaymentDetails | null;
}
export interface ValidatedPaymentRow {
  dueDate: string;
  amountCents: number;
  paymentMethod?: PaymentMethod | null;
  paymentDetails?: PaymentDetails | null;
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

/** Notes may be absent, empty or informal. Only explicitly selected split
 * amounts must sum exactly to the installment. Never interpret notes as receipts. */
export function normalizePaymentDetails(input:unknown, amountCents:number, method?:PaymentMethod|null):PaymentDetails|null {
  if(input==null)return null;
  if(typeof input!=="object"||Array.isArray(input))throw new Error("Invalid payment details");
  const detail=input as Record<string,unknown>;
  const noteOf=(v:unknown)=>{
    if(v==null)return undefined;
    if(typeof v!=="string"||v.length>500)throw new Error("Payment note too long or invalid");
    return v.trim()||undefined;
  };
  const note=noteOf(detail.note);
  let parts:PaymentDetails["parts"];
  if(detail.parts!=null){
    if(!Array.isArray(detail.parts)||detail.parts.length<2||detail.parts.length>20||method!=null)throw new Error("Invalid split payment");
    let sum=0;
    parts=detail.parts.map(p=>{
      if(!p||typeof p!=="object"||!PAYMENT_METHODS.includes(p.method))throw new Error("Invalid split method");
      const n=paymentAmountCents(p.amount);
      if(n<=0)throw new Error("Split amount must be positive");
      sum+=n;
      const partNote=noteOf(p.note);
      return {method:p.method as PaymentMethod,amount:(n/100).toFixed(2),...(partNote?{note:partNote}:{})};
    });
    if(!Number.isSafeInteger(sum)||sum!==amountCents)throw new Error("Split amounts must match installment");
  }
  return note||parts?{...(note?{note}:{}),...(parts?{parts}:{})}:null;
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
    if (row.paymentMethod != null && !PAYMENT_METHODS.includes(row.paymentMethod)) throw new Error("Invalid agreed payment method");
    const paymentDetails=normalizePaymentDetails(row.paymentDetails,amountCents,row.paymentMethod);
    return { dueDate: row.dueDate, amountCents, ...(row.paymentMethod != null ? {paymentMethod:row.paymentMethod} : {}), ...(paymentDetails?{paymentDetails}:{}) };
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

/**
 * Convert an approved plan's amounts to the exact booked ILS contract total.
 * Use cumulative integer ratios instead of independent FX rounding: sums are
 * exact, no negative final remainder, and no double conversion at collection.
 * This also preserves the legacy contract's actual booked ILS total where
 * per-period currency rounding differs from a full-term conversion.
 */
export function convertPaymentPlanToILS(
  plan: ValidatedPaymentPlan, totalILS: PaymentAmount,
): Array<ValidatedPaymentRow & { amountILSCents: number }> {
  if (!plan.complete || plan.totalCents <= 0 || plan.scheduledCents !== plan.totalCents) {
    throw new Error("A complete payment plan is required");
  }
  const ilsCents = paymentAmountCents(totalILS);
  if (ilsCents <= 0) throw new Error("Invalid contract ILS total");
  let cumulative = 0n;
  let allocated = 0n;
  const denominator = BigInt(plan.totalCents);
  const numerator = BigInt(ilsCents);
  const rows = plan.rows.map(row => {
    cumulative += BigInt(row.amountCents);
    const target = cumulative * numerator / denominator;
    const amountILSCents = Number(target - allocated);
    allocated = target;
    if (amountILSCents <= 0) throw new Error("Instalment rounds to zero ILS");
    return { ...row, amountILSCents };
  });
  if (cumulative !== denominator || allocated !== numerator) {
    throw new Error("Converted plan does not match booked contract total");
  }
  return rows;
}

export interface RecognitionPeriod {
  periodStart: string;
  periodEnd: string;
  amountILSCents: number;
}

export interface PaymentRecognitionSlice extends RecognitionPeriod {
  installmentId: number;
  dueDate: string;
}

/**
 * Pure crosswalk between the existing recognition periods and independently
 * agreed payment dates. Both lists must sum to the same booked contract.
 * A due-date change must not move recognition periods or change their totals.
 * A stable installment identifier and period start identify each slice.
 * This function posts nothing; it is a foundation for CTR-05 integration.
 */
export function matchPaymentRecognition(
  periods: readonly RecognitionPeriod[],
  installments: readonly {id: number; dueDate: string; amountILSCents: number}[],
): PaymentRecognitionSlice[] {
  const validCents = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= MAX_CENTS;
  if (!periods.length || !installments.length ||
      periods.some(p => !validDate(p.periodStart) || !validDate(p.periodEnd) || p.periodStart > p.periodEnd || !validCents(p.amountILSCents)) ||
      installments.some(p => !Number.isSafeInteger(p.id) || p.id <= 0 || !validDate(p.dueDate) || !validCents(p.amountILSCents)) ||
      new Set(periods.map(p => p.periodStart)).size !== periods.length ||
      new Set(installments.map(p => p.id)).size !== installments.length) {
    throw new Error("Invalid recognition or instalment schedule");
  }
  const periodTotal = periods.reduce((n,p) => n + BigInt(p.amountILSCents), 0n);
  const installmentTotal = installments.reduce((n,p) => n + BigInt(p.amountILSCents), 0n);
  if (periodTotal !== installmentTotal || periodTotal > BigInt(MAX_CENTS)) throw new Error("Schedule totals differ");
  const recognition = [...periods].sort((a,b) => a.periodStart.localeCompare(b.periodStart));
  const payment = [...installments].sort((a,b) => a.dueDate.localeCompare(b.dueDate) || a.id-b.id);
  const slices: PaymentRecognitionSlice[] = [];
  let i = 0, j = 0;
  let periodRemaining = recognition[0].amountILSCents, paymentRemaining = payment[0].amountILSCents;
  while (i < recognition.length && j < payment.length) {
    const amountILSCents = Math.min(periodRemaining, paymentRemaining);
    const p = recognition[i], installment = payment[j];
    slices.push({ periodStart: p.periodStart, periodEnd: p.periodEnd, amountILSCents,
      installmentId: installment.id, dueDate: installment.dueDate });
    periodRemaining -= amountILSCents;
    paymentRemaining -= amountILSCents;
    if (periodRemaining === 0) { i++; periodRemaining = recognition[i]?.amountILSCents ?? 0; }
    if (paymentRemaining === 0) { j++; paymentRemaining = payment[j]?.amountILSCents ?? 0; }
  }
  if (i !== recognition.length || j !== payment.length) throw new Error("Unmatched payment recognition balance");
  return slices;
}
