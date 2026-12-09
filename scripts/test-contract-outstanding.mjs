import assert from "node:assert/strict";
import {test} from "node:test";
import {contractOutstanding as balance} from "../artifacts/api-server/src/lib/contractOutstanding.ts";
const today="2026-12-09",cutoff="2026-12-31";
const r=(key,dueDate,cents)=>({key,dueDate,cents});
const charge=(key,dueDate,amountCents,paidCents,adjustmentCents=0)=>({key,dueDate,amountCents,paidCents,adjustmentCents});
test("cross-year: complete contract is default, calendar year separate",()=>{
 const s=[r("a","2026-08-20",510000),r("b","2026-11-20",510000),r("c","2027-02-20",510000),r("d","2027-05-20",510000)];
 const b=balance(s,[charge("a","2026-08-20",510000,510000),charge("b","2026-11-20",510000,510000)],0,0,cutoff,today);
 assert.equal(b.grossILS,20400);assert.equal(b.remainingContractILS,10200);assert.equal(b.remainingYearILS,0);assert.equal(b.postedRentRemainingILS,0);
 assert.equal(balance(s,[],0,0,"2027-12-31","2027-01-01").remainingContractILS,20400);
});
test("stale accrual does not increase contractual amount",()=>{
 const s=[r("a","2026-03-01",465000),r("b","2026-06-01",465000)];
 const b=balance(s,[charge("a","2026-03-01",600000,415000),charge("b","2026-06-01",465000,0)],0,0,cutoff,today);
 assert.equal(b.remainingContractILS,5150);assert.equal(b.remainingYearILS,5150);assert.equal(b.postedRentRemainingILS,6500);assert.equal(b.needsReview,true);
 const c=balance(s,[charge("a","2026-03-01",465000,415000,-135000)],0,0,cutoff,today);
 assert.equal(c.adjustmentReview,true);assert.equal(c.remainingContractILS,null);
});
test("genuine discount on matching original rent, linked advances, unassigned credit",()=>{
 const s=[r("a","2026-11-01",170000),r("b","2027-01-01",170000)];
 const b=balance(s,[charge("a","2026-11-01",110000,100000,-60000)],50000,30000,cutoff,today);
 assert.equal(b.netILS,2800);assert.equal(b.paidILS,1500);assert.equal(b.remainingContractILS,1300);assert.equal(b.remainingYearILS,0);assert.equal(b.unattributedTenantCreditILS,300);assert.equal(b.needsReview,true);
});
test("exact cents and explicit overpayment",()=>{
 const b=balance([r("a","2026-12-31",101)],[],102,0,cutoff,today);
 assert.equal(b.remainingContractILS,0);assert.equal(b.creditILS,0.01);assert.equal(b.remainingYearILS,0);
});
test("unmatched posted rent blocks cutoff but not agreed total",()=>{
 const b=balance([r("a","2027-01-01",10000)],[charge("z","2026-12-01",2000,1000)],0,0,cutoff,today);
 assert.equal(b.remainingContractILS,90);assert.equal(b.remainingYearILS,null);assert.equal(b.needsReview,true);
});

test("posted debt remains separate when payment confirmation and allocations disagree",()=>{
 const b=balance([r("a","2026-12-31",10000)],[{...charge("a","2026-12-31",10000,0),postedAllocatedCents:4000}],0,0,cutoff,today);
 assert.equal(b.remainingContractILS,100);assert.equal(b.postedRentRemainingILS,60);assert.equal(b.needsReview,true);
});
