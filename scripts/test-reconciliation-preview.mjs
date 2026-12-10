import assert from "node:assert/strict";
import {test} from "node:test";
import {reviewReconciliation as review} from "../artifacts/api-server/src/lib/reconciliationPreview.ts";
const base={totalMinor:120000,totalCents:393288,startDate:"2026-07-01",endDate:"2027-06-30",cutoff:"2026-12-31"};
const rows=Array.from({length:12},(_,i)=>({id:i+1,dueDate:new Date(Date.UTC(2026,6+i,1)).toISOString().slice(0,10),minor:10000,...(i>=5?{chequeId:i+1}:{})}));
const cheques=rows.slice(5).map(r=>({id:r.id,minor:r.minor,status:r.id===6?"cleared":"pending",...(r.id===6?{receiptId:2}:{})}));
const receipts=[{id:1,date:"2026-07-01",minor:50000,bookedCents:167315,collected:true},{id:2,date:"2026-12-05",minor:10000,bookedCents:33463,collected:true,chequeId:6}];
test("FX difference is never another rent payment; cleared cheque is allocated once",()=>{
 const r=review({...base,rows,receipts,cheques});
 assert.equal(r.remainingMinor,60000);assert.equal(r.remainingCents,196644);assert.equal(r.yearMinor,0);assert.equal(r.pendingMinor,60000);
 assert.equal(r.allocations.length,6);assert.equal(r.fx.reduce((n,x)=>n+x.differenceCents,0),4134);assert.equal(r.credits.length,0);
 assert.deepEqual(review({...base,rows,receipts,cheques}),r);
});
test("wrong or duplicate cheque and incomplete agreements are rejected",()=>{
 assert.throws(()=>review({...base,rows:rows.slice(1),receipts,cheques}));
 assert.throws(()=>review({...base,rows:rows.map(r=>r.id===7?{...r,chequeId:6}:r),receipts,cheques}));
 assert.throws(()=>review({...base,rows,receipts:receipts.slice(0,1),cheques}));
});
test("actual overpayment is not FX and a pending receipt does not pay rent",()=>{
 const r=review({totalMinor:100,totalCents:327,startDate:"2026-01-01",endDate:"2026-12-31",cutoff:"2026-12-31",rows:[{id:1,dueDate:"2026-01-01",minor:100}],receipts:[{id:1,date:"2026-01-01",minor:110,bookedCents:363,collected:true},{id:2,date:"2026-01-02",minor:100,bookedCents:330,collected:false,chequeId:2}],cheques:[{id:2,minor:100,status:"pending",receiptId:2}]});
 assert.equal(r.remainingMinor,0);assert.deepEqual(r.credits,[{receiptId:1,minor:10,bookedCents:33}]);assert.equal(r.fx[0].differenceCents,3);
});
test("cumulative floor preserves the exact booked total, including final rounding",()=>{
 const r=review({totalMinor:300,totalCents:983,startDate:"2026-01-01",endDate:"2026-12-31",cutoff:"2026-12-31",rows:[1,2,3].map(id=>({id,minor:100,dueDate:"2026-01-0"+id})),receipts:[],cheques:[]});
 assert.deepEqual(r.charges.map(x=>x.cents),[327,328,328]);assert.equal(r.remainingCents,983);
});
