/**
 * CTR-06/07 domain rules. All money is booked ILS integer cents; no floating
 * point arithmetic, database writes, receipt creation or ledger posting.
 * The transaction layer must lock the tenant, re-read/verify the snapshots,
 * check the financial period, persist the immutable event + allocations and
 * append balanced journal legs. A preview is NOT authority to post.
 */
export const MAX_ADJUSTMENT_CENTS = 99_999_999_999_999;
export type ChargeKind = 'rent' | 'late_fee';
export type ChargeStatus = 'open' | 'settled' | 'cancelled';
export interface AllocationSnapshot { id: number; receiptId: number; receiptDate: string; cents: number; }
export interface ChargeSnapshot {
  id: number; contractId: number; tenantId: number; kind: ChargeKind;
  dueDate: string; status: ChargeStatus; amountCents: number; allocatedCents: number;
  allocations: readonly AllocationSnapshot[];
}
export interface AdjustmentContext { effectiveDate: string; today: string; reason: string; }
export interface AdjustmentTarget { charge: ChargeSnapshot; deltaCents: number; }
export interface AllocationRelease { allocationId: number; receiptId: number; beforeCents: number; releasedCents: number; afterCents: number; }
export interface ChargeAdjustmentPreview {
  chargeId: number; kind: ChargeKind; deltaCents: number; beforeCents: number; afterCents: number;
  allocatedBeforeCents: number; allocatedAfterCents: number; dueBeforeCents: number; dueAfterCents: number;
  statusAfter: 'open' | 'settled'; releases: AllocationRelease[]; releasedCreditCents: number;
}
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
function id(n: number): boolean { return Number.isSafeInteger(n) && n > 0 && n <= 2147483647; }
function money(n: number): boolean { return Number.isSafeInteger(n) && n >= 0 && n <= MAX_ADJUSTMENT_CENTS; }
function date(v: string): boolean { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v; }
function sum(values: readonly number[]): number { let total = 0; for (const value of values) { assert(money(value), 'Invalid money'); total += value; assert(money(total), 'Money total exceeds storage range'); } return total; }
function validateContext(c: AdjustmentContext) {
  assert(date(c.effectiveDate) && date(c.today) && c.effectiveDate <= c.today, 'Invalid or future adjustment date');
  assert(typeof c.reason === 'string' && c.reason.trim().length > 0 && c.reason.trim().length <= 1000, 'Reason is required');
}
function validateCharge(c: ChargeSnapshot) {
  assert(id(c.id) && id(c.contractId) && id(c.tenantId) && date(c.dueDate), 'Invalid charge identity or date');
  assert(c.kind === 'rent' || c.kind === 'late_fee', 'Invalid charge kind');
  assert(c.status === 'open' || c.status === 'settled', 'Cancelled or invalid charge');
  assert(money(c.amountCents) && money(c.allocatedCents) && c.allocatedCents <= c.amountCents, 'Invalid charge amount or allocated balance');
  assert(c.status === (c.allocatedCents === c.amountCents ? 'settled' : 'open'), 'Stale charge status');
  assert(Array.isArray(c.allocations) && c.allocations.every(a => id(a.id) && id(a.receiptId) && date(a.receiptDate) && money(a.cents) && a.cents > 0), 'Invalid receipt allocation');
  assert(new Set(c.allocations.map(a => a.id)).size === c.allocations.length, 'Duplicate allocation identity');
  assert(sum(c.allocations.map(a => a.cents)) === c.allocatedCents, 'Allocation total differs from recorded charge balance');
}
/** Percent in basis points (1% = 100); round half-up once, to a cent. */
export function percentageDiscountCents(baseCents: number, basisPoints: number): number {
  assert(money(baseCents) && Number.isSafeInteger(basisPoints) && basisPoints > 0 && basisPoints <= 10_000, 'Invalid percentage or base');
  return Number((BigInt(baseCents) * BigInt(basisPoints) + 5_000n) / 10_000n);
}
/** Exact proportional draft allocation, with deterministic cumulative rounding.
 * All targets/weights must be explicitly chosen by the operator; this helper
 * never selects a target or applies an adjustment automatically. */
export function distributeAdjustmentCents(totalCents: number, weights: readonly {chargeId:number; weightCents:number}[]): {chargeId:number;cents:number}[] {
  assert(money(totalCents) && totalCents > 0 && weights.length > 0 && weights.length <= 600, 'Invalid adjustment or target count');
  assert(weights.every(w=>id(w.chargeId) && money(w.weightCents) && w.weightCents > 0) && new Set(weights.map(w=>w.chargeId)).size===weights.length, 'Invalid or duplicate targets');
  const denominator=BigInt(sum(weights.map(w=>w.weightCents)));
  let cumulative=0n, previous=0n;
  return weights.map(w=>{ cumulative+=BigInt(w.weightCents); const target=cumulative*BigInt(totalCents)/denominator; const cents=Number(target-previous); previous=target; return {chargeId:w.chargeId,cents}; });
}
/** Preview a single signed adjustment. A paid charge can receive a discount:
 * release only surplus allocation, newest receipt first. The source receipt
 * and its cash/bank posting are NOT changed. A later FIFO reconciliation may
 * allocate that freed credit to other open charges; never count it as a refund.
 * A zero net charge remains settled, not cancelled. */
function previewTarget({charge:c,deltaCents}:AdjustmentTarget):ChargeAdjustmentPreview {
  validateCharge(c);
  assert(Number.isSafeInteger(deltaCents) && deltaCents !== 0 && Math.abs(deltaCents)<=MAX_ADJUSTMENT_CENTS, 'Invalid adjustment amount');
  const afterCents=c.amountCents+deltaCents;
  assert(money(afterCents), 'Adjustment exceeds charge amount or storage range');
  const allocatedAfterCents=Math.min(c.allocatedCents,afterCents);
  const releasedCreditCents=c.allocatedCents-allocatedAfterCents;
  let remaining=releasedCreditCents;
  const releases: AllocationRelease[]=[];
  const ordered=[...c.allocations].sort((a,b)=>b.receiptDate.localeCompare(a.receiptDate)||b.receiptId-a.receiptId||b.id-a.id);
  for(const a of ordered){ if(remaining===0)break;const release=Math.min(remaining,a.cents);releases.push({allocationId:a.id,receiptId:a.receiptId,beforeCents:a.cents,releasedCents:release,afterCents:a.cents-release});remaining-=release; }
  assert(remaining===0,'Unable to release surplus allocations');
  return {chargeId:c.id,kind:c.kind,deltaCents,beforeCents:c.amountCents,afterCents,allocatedBeforeCents:c.allocatedCents,allocatedAfterCents,dueBeforeCents:c.amountCents-c.allocatedCents,dueAfterCents:afterCents-allocatedAfterCents,statusAfter:afterCents===allocatedAfterCents?'settled':'open',releases,releasedCreditCents};
}
export function previewContractAdjustment(input: AdjustmentContext & {contractId:number;tenantId:number;targets:readonly AdjustmentTarget[]}) {
  validateContext(input);
  assert(id(input.contractId)&&id(input.tenantId)&&Array.isArray(input.targets)&&input.targets.length>0&&input.targets.length<=600,'Invalid adjustment targets');
  assert(input.targets.every(t=>t.charge.contractId===input.contractId&&t.charge.tenantId===input.tenantId),'Charge belongs to another contract or tenant');
  assert(new Set(input.targets.map(t=>t.charge.id)).size===input.targets.length,'Duplicate charge');
  const positive=input.targets[0].deltaCents>0;
  assert(input.targets.every(t=>(t.deltaCents>0)===positive),'Do not mix additions and discounts in one event');
  const rows=input.targets.map(previewTarget);
  assert(new Set(rows.flatMap(r=>r.releases.map(a=>a.allocationId))).size===rows.flatMap(r=>r.releases).length,'Duplicate allocation across charges');
  const totalCents=sum(rows.map(r=>Math.abs(r.deltaCents)));
  const beforeCents=sum(rows.map(r=>r.beforeCents)),afterCents=sum(rows.map(r=>r.afterCents));
  const dueBeforeCents=sum(rows.map(r=>r.dueBeforeCents)),dueAfterCents=sum(rows.map(r=>r.dueAfterCents));
  const releasedCreditCents=sum(rows.map(r=>r.releasedCreditCents));
  const deltaCents=positive?totalCents:-totalCents;
  assert(afterCents-beforeCents===deltaCents && dueAfterCents-dueBeforeCents-releasedCreditCents===deltaCents,'Adjustment does not conserve receivable/credit balance');
  const rentDeltaCents=rows.filter(r=>r.kind==='rent').reduce((n,r)=>n+r.deltaCents,0);
  const lateFeeDeltaCents=deltaCents-rentDeltaCents;
  return {contractId:input.contractId,tenantId:input.tenantId,effectiveDate:input.effectiveDate,reason:input.reason.trim(),type:positive?'addition' as const:'discount' as const,rows,totalCents,deltaCents,rentDeltaCents,lateFeeDeltaCents,beforeCents,afterCents,dueBeforeCents,dueAfterCents,releasedCreditCents,cashDeltaCents:0 as const};
}
/** A deferral changes collection timing, never rent recognition, amounts or
 * receipts. Paid/cancelled charges cannot be deferred. An agreed date beyond
 * the term is explicit; it does not extend the rental contract. */
export function previewReschedule(input:AdjustmentContext&{charge:ChargeSnapshot;contractStart:string;contractEnd:string;newDueDate:string;allowBeyondTerm?:boolean}) {
  validateContext(input); validateCharge(input.charge);
  const c=input.charge;
  assert(c.status==='open','Only outstanding charges can be rescheduled');
  assert(date(input.contractStart)&&date(input.contractEnd)&&input.contractStart<=input.contractEnd&&date(input.newDueDate),'Invalid contract term or new date');
  assert(input.newDueDate!==c.dueDate&&input.newDueDate>=input.contractStart&&input.newDueDate>=input.effectiveDate,'Invalid new collection date');
  assert(input.newDueDate<=input.contractEnd||input.allowBeyondTerm===true,'Explicit approval required for collection after contract term');
  return {chargeId:c.id,contractId:c.contractId,tenantId:c.tenantId,effectiveDate:input.effectiveDate,reason:input.reason.trim(),oldDueDate:c.dueDate,newDueDate:input.newDueDate,amountCents:c.amountCents,allocatedCents:c.allocatedCents,outstandingCents:c.amountCents-c.allocatedCents,ledgerDeltaCents:0 as const,cashDeltaCents:0 as const};
}
