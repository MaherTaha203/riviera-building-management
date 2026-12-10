import assert from "node:assert/strict";
import {test} from "node:test";
import {settlementAmounts as settle} from "../artifacts/api-server/src/lib/settlementAmounts.ts";
const base={installmentMinor:10000,installmentCents:36000,settledMinor:0,settledCents:0,receiptMinor:10000,bookedCents:37000};
test("positive and negative FX are distinct from rent and credit",()=>{
 assert.deepEqual(settle(base),{appliedMinor:10000,unallocatedMinor:0,settlementCents:36000,bookedAppliedCents:37000,unallocatedBookedCents:0,fxCents:1000,receivableCents:36000});
 assert.equal(settle({...base,bookedCents:35000}).fxCents,-1000);
 assert.equal(settle({...base,bookedCents:36000}).fxCents,0);
});
test("genuine overpayment is split from FX",()=>{
 const a=settle({...base,receiptMinor:12000,bookedCents:44400});
 assert.equal(a.unallocatedMinor,2000);assert.equal(a.unallocatedBookedCents,7400);assert.equal(a.fxCents,1000);assert.equal(a.receivableCents,43400);
 assert.equal(a.receivableCents+a.fxCents,44400);
});
test("split payment, arbitrary reversal and final cent conserve booked base",()=>{
 const p={...base,installmentMinor:300,installmentCents:983,receiptMinor:100,bookedCents:340};
 const a=settle(p), b=settle({...p,settledMinor:100,settledCents:a.settlementCents});
 assert.equal(a.settlementCents,327);assert.equal(b.settlementCents,328);
 const c=settle({...p,settledMinor:100,settledCents:b.settlementCents});
 const d=settle({...p,settledMinor:200,settledCents:b.settlementCents+c.settlementCents});
 assert.equal(b.settlementCents+c.settlementCents+d.settlementCents,983);
});
test("invalid numbers, incompatible totals and zero rounding fail closed",()=>{
 for(const input of [{receiptMinor:0},{bookedCents:-1},{settledMinor:10001},{settledCents:36001},{settledMinor:0,settledCents:1},{receiptMinor:1.1},{installmentCents:1,receiptMinor:1}])assert.throws(()=>settle({...base,...input}));
});
