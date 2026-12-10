// REC-03–08: read-only, exact-cent settlement rehearsal. No bank or ledger writes.
// All input amounts are integer minor units. Historical receipt value is not
// a contractual settlement amount when the exchange rate differs.
export type ReconciliationRow={id:number;dueDate:string;minor:number;chequeId?:number};
export type ReconciliationReceipt={id:number;date:string;minor:number;bookedCents:number;collected:boolean;chequeId?:number};
export type ReconciliationCheque={id:number;minor:number;status:"pending"|"cleared"|"bounced";receiptId?:number};
export function reviewReconciliation(input:{totalMinor:number;totalCents:number;startDate:string;endDate:string;cutoff:string;rows:ReconciliationRow[];receipts:ReconciliationReceipt[];cheques:ReconciliationCheque[]}) {
 const {totalMinor,totalCents,rows,receipts,cheques}=input;
 const positive=(n:number)=>Number.isSafeInteger(n)&&n>0;
 if(!positive(totalMinor)||!positive(totalCents)||!rows.length||rows.some(r=>!positive(r.minor)||r.dueDate<input.startDate||r.dueDate>input.endDate)||rows.reduce((n,r)=>n+r.minor,0)!==totalMinor)throw Error("invalid agreement");
 for(const list of [rows,receipts,cheques])if(list.some(r=>!positive(r.id))||new Set(list.map(r=>r.id)).size!==list.length)throw Error("duplicate identity");
 if(receipts.some(r=>!positive(r.minor)||!positive(r.bookedCents))||cheques.some(c=>!positive(c.minor)))throw Error("invalid money");
 const ordered=[...rows].sort((a,b)=>a.dueDate.localeCompare(b.dueDate)||a.id-b.id);
 const chequeMap=new Map(cheques.map(c=>[c.id,c]));
 const chequeIds=ordered.flatMap(r=>r.chequeId==null?[]:[r.chequeId]);
 if(new Set(chequeIds).size!==chequeIds.length||ordered.some(r=>r.chequeId!=null&&chequeMap.get(r.chequeId)?.minor!==r.minor))throw Error("invalid cheque link");
 for(const c of cheques)if(c.status==="cleared"&&(!receipts.some(r=>r.id===c.receiptId&&r.chequeId===c.id&&r.collected&&r.minor===c.minor)))throw Error("cleared cheque requires original collected receipt");
 if(receipts.some(r=>r.chequeId!=null&&(!chequeMap.has(r.chequeId)||chequeMap.get(r.chequeId)?.receiptId!==r.id||r.collected!==(chequeMap.get(r.chequeId)?.status==="cleared"))))throw Error("receipt/cheque mismatch");
 const convert=(n:number)=>Number(BigInt(n)*BigInt(totalCents)/BigInt(totalMinor));
 let cumulative=0;
 const charges=ordered.map(r=>{const base=convert(cumulative);cumulative+=r.minor;return {...r,cents:convert(cumulative)-base,paidMinor:0,paidCents:0};});
 if(charges.some(c=>c.cents<=0))throw Error("zero base installment");
 const allocations:Array<{receiptId:number;rowId:number;minor:number;cents:number}>=[];
 const fx:Array<{receiptId:number;bookedCents:number;settlementCents:number;differenceCents:number}>=[];
 const credits:Array<{receiptId:number;minor:number;bookedCents:number}>=[];
 for(const v of [...receipts].sort((a,b)=>a.date.localeCompare(b.date)||a.id-b.id)){
  if(!v.collected)continue;
  let left=v.minor,settlement=0;
  // A cheque with a confirmed installment is applied there, not to another
  // installment merely because it is older; other receipts settle FIFO.
  const candidates=v.chequeId==null?charges:charges.filter(c=>c.chequeId===v.chequeId);
  for(const c of candidates){
   const applied=Math.min(left,c.minor-c.paidMinor);
   if(applied<=0)continue;
   const target=Number(BigInt(c.paidMinor+applied)*BigInt(c.cents)/BigInt(c.minor));
   const cents=target-c.paidCents;
   c.paidMinor+=applied;c.paidCents=target;left-=applied;settlement+=cents;
   allocations.push({receiptId:v.id,rowId:c.id,minor:applied,cents});
   if(left===0)break;
  }
  const bookedApplied=Number(BigInt(v.minor-left)*BigInt(v.bookedCents)/BigInt(v.minor));
  fx.push({receiptId:v.id,bookedCents:bookedApplied,settlementCents:settlement,differenceCents:bookedApplied-settlement});
  if(left>0)credits.push({receiptId:v.id,minor:left,bookedCents:v.bookedCents-bookedApplied});
 }
 const remainingMinor=charges.reduce((s,c)=>s+c.minor-c.paidMinor,0);
 const remainingCents=charges.reduce((s,c)=>s+c.cents-c.paidCents,0);
 return {charges,allocations,fx,credits,remainingMinor,remainingCents,yearMinor:charges.filter(c=>c.dueDate<=input.cutoff).reduce((s,c)=>s+c.minor-c.paidMinor,0),pendingMinor:cheques.filter(c=>c.status==="pending").reduce((s,c)=>s+c.minor,0)};
}
