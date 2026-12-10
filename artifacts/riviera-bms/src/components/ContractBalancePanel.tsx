import {formatAmount} from "@/lib/format";

export type ContractBalance = {
  grossILS:number; netILS:number|null; paidILS:number; remainingContractILS:number|null;
  remainingYearILS:number|null; remainingTodayILS:number|null; postedRentRemainingILS:number;
  creditILS:number|null; unattributedTenantCreditILS:number; cutoff:string; needsReview:boolean; adjustmentReview:boolean;
};
type Row={tenantId:number;contractualBalance?:ContractBalance};
export function readBalance(contract:unknown):ContractBalance|undefined {
  return (contract as Row|null|undefined)?.contractualBalance;
}
export function summarizeBalances(contracts:readonly unknown[]) {
  const rows=contracts as Row[], balances=rows.map(readBalance);
  const sum=(key:"grossILS"|"netILS"|"paidILS"|"remainingContractILS"|"remainingYearILS"|"remainingTodayILS"|"postedRentRemainingILS"|"creditILS")=>
    balances.some(b=>b?.[key]==null)?null:balances.reduce((n,b)=>n+Math.round(b![key]!*100),0)/100;
  const credits=new Map<number,number>();
  for(const r of rows)if(r.contractualBalance)credits.set(r.tenantId,r.contractualBalance.unattributedTenantCreditILS);
  return {grossILS:sum("grossILS"),netILS:sum("netILS"),paidILS:sum("paidILS"),remainingContractILS:sum("remainingContractILS"),
    remainingYearILS:sum("remainingYearILS"),remainingTodayILS:sum("remainingTodayILS"),postedRentRemainingILS:sum("postedRentRemainingILS"),
    creditILS:sum("creditILS"),unattributedTenantCreditILS:[...credits.values()].reduce((n,v)=>n+Math.round(v*100),0)/100,
    cutoff:balances[0]?.cutoff??String(new Date().getFullYear())+"-12-31", needsReview:balances.some(b=>!b||b.needsReview),
    adjustmentReview:balances.some(b=>b?.adjustmentReview)};
}
export const balanceMoney=(n:number|null|undefined)=>n==null?"—":formatAmount(n,"ILS");
export function ContractBalancePanel({contracts,scope}:{contracts:readonly unknown[];scope?:string}){
  const b=summarizeBalances(contracts);
  return <section className="rounded-md border p-3 space-y-2" data-testid="contractual-balance">
    {scope&&<p className="text-xs text-muted-foreground">{scope}</p>}
    <div><span className="text-sm">المتبقي حتى نهاية العقد</span><strong className="block text-xl ltr-nums">{balanceMoney(b.remainingContractILS)}</strong></div>
    <dl className="grid grid-cols-2 gap-2 text-sm">{[["صافي قيمة العقد",b.netILS],["السداد المنسوب للعقد",b.paidILS],["المتبقي حتى نهاية "+b.cutoff.slice(0,4),b.remainingYearILS],["المستحق حتى اليوم وفق الاتفاق",b.remainingTodayILS],["متبقي استحقاقات الإيجار الصادرة",b.postedRentRemainingILS],["فائض السداد",b.creditILS]].map(([label,value])=><div key={String(label)}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="font-medium ltr-nums">{balanceMoney(value as number|null)}</dd></div>)}</dl>
    {b.unattributedTenantCreditILS>0&&<p className="text-xs text-amber-700">مقبوضات غير منسوبة لعقد: {balanceMoney(b.unattributedTenantCreditILS)} — لم تخصم من الرصيد التعاقدي.</p>}
    {b.needsReview&&<p role="status" className="text-xs text-amber-700">الرصيد يحتاج مراجعة تخصيص المقبوضات أو مطابقة الاستحقاقات. الأرقام التعاقدية ليست قيوداً محاسبية.</p>}
  </section>;
}
