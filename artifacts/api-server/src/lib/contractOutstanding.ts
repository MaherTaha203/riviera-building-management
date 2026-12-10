// Read-only contractual projection, distinct from issued accounting charges.
export type ScheduledRent = { key:string; dueDate:string; cents:number };
export type IssuedRent = { key:string; amountCents:number; adjustmentCents:number; paidCents:number; postedAllocatedCents?:number; dueDate:string };
export function contractOutstanding(schedule:ScheduledRent[], issued:IssuedRent[], attributedAdvanceCents:number, unattributedCreditCents:number, cutoff:string, today:string) {
  const expected=new Map(schedule.map(r=>[r.key,r]));
  const posted=new Map<string,IssuedRent>();
  let review=false, cutoffReview=false, adjustmentReview=false;
  let allocated=0, postedOutstanding=0;
  for(const r of issued){
    allocated+=r.paidCents; postedOutstanding+=r.amountCents-(r.postedAllocatedCents??r.paidCents);
    if(r.postedAllocatedCents!=null&&r.postedAllocatedCents!==r.paidCents)review=true;
    const match=expected.get(r.key);
    if(!match||posted.has(r.key)){review=true;cutoffReview=true; if(r.adjustmentCents)adjustmentReview=true;continue;}
    posted.set(r.key,r);
    if(r.amountCents-r.adjustmentCents!==match.cents||r.dueDate!==match.dueDate){
      review=true;
      // Legacy events have no correction/discount classification.
      // An adjustment against a stale accrual cannot safely reduce the contract a second time.
      if(r.adjustmentCents)adjustmentReview=true;
      if(r.dueDate!==match.dueDate)cutoffReview=true;
    }
  }
  let gross=0,net=0,throughYear=0,throughToday=0,advance=attributedAdvanceCents;
  for(const row of [...schedule].sort((a,b)=>a.dueDate.localeCompare(b.dueDate))){
    gross+=row.cents;
    const r=posted.get(row.key);
    const delta=r&&r.amountCents-r.adjustmentCents===row.cents?r.adjustmentCents:0;
    const obligation=row.cents+delta;
    net+=obligation;
    const paid=r?.paidCents??0;
    let remaining=Math.max(0,obligation-paid);
    if(paid>obligation){review=true;cutoffReview=true;}
    const used=Math.min(remaining,advance);advance-=used;remaining-=used;
    if(row.dueDate<=cutoff)throughYear+=remaining;
    if(row.dueDate<=today)throughToday+=remaining;
  }
  const paid=allocated+attributedAdvanceCents;
  const balance=net-paid;
  const ils=(n:number)=>n/100;
  return {
    grossILS:ils(gross),netILS:adjustmentReview?null:ils(net),
    paidILS:ils(paid),
    remainingContractILS:adjustmentReview?null:ils(Math.max(0,balance)),
    creditILS:adjustmentReview?null:ils(Math.max(0,-balance)),
    remainingYearILS:(cutoffReview||adjustmentReview)?null:ils(throughYear),
    remainingTodayILS:(cutoffReview||adjustmentReview)?null:ils(throughToday),
    postedRentRemainingILS:ils(postedOutstanding),
    unattributedTenantCreditILS:ils(unattributedCreditCents),
    cutoff, needsReview:review||unattributedCreditCents>0, adjustmentReview,
  };
}
