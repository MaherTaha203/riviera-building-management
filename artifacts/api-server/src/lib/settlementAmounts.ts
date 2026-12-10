// REC-INT-04: exact integer minor-unit settlement; input receipt and
// installment share a currency. FX is not a receipt or an extra rent payment.
// The current applied totals are authoritative after any reversal.
const MAX=99_999_999_999_999;
function valid(v:number){return Number.isSafeInteger(v)&&v>=0&&v<=MAX;}
export function settlementAmounts(p:{installmentMinor:number;installmentCents:number;settledMinor:number;settledCents:number;receiptMinor:number;bookedCents:number}){
 const {installmentMinor,installmentCents,settledMinor,settledCents,receiptMinor,bookedCents}=p;
 if(!Object.values(p).every(valid)||!installmentMinor||!installmentCents||!receiptMinor||!bookedCents||settledMinor>installmentMinor||settledCents>installmentCents||(settledMinor===0&&settledCents!==0)||(settledMinor===installmentMinor&&settledCents!==installmentCents))throw Error("invalid settlement inputs");
 const appliedMinor=Math.min(receiptMinor,installmentMinor-settledMinor);
 const unallocatedMinor=receiptMinor-appliedMinor;
 const ratio=(a:number,b:number,d:number)=>Number(BigInt(a)*BigInt(b)/BigInt(d));
 // Allocate the remaining base amount proportionally. A final payment takes
 // the exact remainder, even when a prior partial payment was reversed.
 const settlementCents=appliedMinor===0?0:ratio(appliedMinor,installmentCents-settledCents,installmentMinor-settledMinor);
 if(appliedMinor>0&&settlementCents===0)throw Error("settlement rounds to zero");
 const bookedAppliedCents=ratio(appliedMinor,bookedCents,receiptMinor);
 const unallocatedBookedCents=bookedCents-bookedAppliedCents;
 const fxCents=bookedAppliedCents-settlementCents;
 return {appliedMinor,unallocatedMinor,settlementCents,bookedAppliedCents,unallocatedBookedCents,fxCents,receivableCents:settlementCents+unallocatedBookedCents};
}
