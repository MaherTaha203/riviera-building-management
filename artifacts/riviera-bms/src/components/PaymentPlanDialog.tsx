import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { getUser } from "@/lib/auth";
import { invalidateFinancial } from "@/lib/invalidate";
import { Plus, Trash2 } from "lucide-react";

type Row = { dueDate: string; amount: string };
type PlanResponse = {
  agreement: { total: string; totalILS: string; currency: string; startDate: string; endDate: string };
  latest: { revision: number; status: string; total: string; currency: string } | null;
  installments: Array<Row & { id: number }>;
  revisions: Array<{ id: number; revision: number; status: string; createdAt: string }>;
};

function cents(value: string): number | null {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const n = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(n) && n <= 99_999_999_999_999 ? n : null;
}
const money = (n: number) => (n / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function DraftEditor({ data, contractId, onClose }: { data: PlanResponse; contractId: number; onClose: () => void }) {
  const [rows, setRows] = useState(() => data.installments.map((r, i) => ({ dueDate: r.dueDate, amount: r.amount, key: i })));
  const [nextKey, setNextKey] = useState(data.installments.length);
  const qc = useQueryClient();
  const { toast } = useToast();
  const path = "/api/contracts/" + contractId + "/payment-plans";
  const total = cents(data.agreement.total);
  const sum = rows.reduce((n, r) => n + (cents(r.amount) ?? 0), 0);
  const valid = total !== null && Number.isSafeInteger(sum) && sum <= total && rows.every(r => {
    const amount = cents(r.amount);
    return amount !== null && amount > 0 && r.dueDate >= data.agreement.startDate && r.dueDate <= data.agreement.endDate;
  });
  const viewer = getUser()?.role === "viewer";
  const save = useMutation({
    mutationFn: () => customFetch(path + "/draft", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedRevision: data.latest?.revision ?? 0, rows: rows.map(({dueDate,amount}) => ({dueDate,amount})) }) }),
    onSuccess: async () => { await qc.invalidateQueries({queryKey:[path]}); await invalidateFinancial(qc); toast({title:"تم حفظ مسودة جدول الدفعات"}); onClose(); },
    onError: (e: Error) => toast({ title:"تعذر الحفظ", description:e.message, variant:"destructive" }),
  });
  const [confirmApproval,setConfirmApproval] = useState(false);
  const approved = data.latest?.status === "approved";
  const unchanged = rows.length === data.installments.length && rows.every((r,i)=>r.dueDate===data.installments[i].dueDate && cents(r.amount)===cents(data.installments[i].amount));
  const approve = useMutation({
    mutationFn: () => customFetch(path + "/approve", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({expectedRevision:data.latest?.revision})}),
    onSuccess: async () => {await qc.invalidateQueries({queryKey:[path]});await invalidateFinancial(qc);toast({title:"تم اعتماد جدول الدفعات؛ توليد الاستحقاقات إجراء مستقل"});onClose();},
    onError:(e:Error)=>{setConfirmApproval(false);toast({title:"تعذر الاعتماد",description:e.message,variant:"destructive"});},
  });
  const locked = viewer || approved || save.isPending || approve.isPending;
  const canApprove = !locked && unchanged && valid && rows.length>0 && sum===total && data.latest?.status==="draft";
  const add = () => {setRows(old => [...old, {key: nextKey, dueDate:data.agreement.startDate, amount:""}]); setNextKey(k=>k+1);};
  return <>
    <div className="min-h-0 overflow-y-auto space-y-3 px-1 py-2">
      <div className="rounded-md border p-3 text-sm space-y-1">
        <div className="flex justify-between"><span>إجمالي العقد ({data.agreement.currency})</span><strong dir="ltr">{total === null ? "—" : money(total)}</strong></div>
        <div className="flex justify-between"><span>مجموع الدفعات</span><strong dir="ltr">{money(sum)}</strong></div>
        <div className="flex justify-between"><span>المتبقي للتوزيع</span><strong dir="ltr" className={sum > (total ?? 0) ? "text-destructive" : ""}>{total === null ? "—" : money(total-sum)}</strong></div>
      </div>
      <p className="text-xs text-muted-foreground">{approved ? "جدول معتمد — توليد الاستحقاقات إجراء مستقل، والتغييرات المالية تتطلب إجراءً موثقاً." : "احفظ المسودة أولاً ثم اعتمدها. الاعتماد لا يولّد استحقاقات ولا يقبض أموالاً."}</p>
      {data.latest && <p className="text-xs text-muted-foreground">الإصدار {data.latest.revision} · {data.revisions.length} إصدار محفوظ</p>}
      <div className="grid grid-cols-[1fr_1fr_32px] gap-2 text-xs text-muted-foreground"><span>تاريخ الدفعة</span><span>المبلغ ({data.agreement.currency})</span><span/></div>
      {rows.map((r,i) => <div key={r.key} className="grid grid-cols-[1fr_1fr_32px] gap-2 items-center">
        <Input type="date" dir="ltr" aria-label={"تاريخ الدفعة " + (i+1)} min={data.agreement.startDate} max={data.agreement.endDate} value={r.dueDate} disabled={locked} onChange={e=>setRows(old=>old.map(x=>x.key===r.key?{...x,dueDate:e.target.value}:x))}/>
        <Input inputMode="decimal" dir="ltr" aria-label={"مبلغ الدفعة " + (i+1)} value={r.amount} disabled={locked} onChange={e=>setRows(old=>old.map(x=>x.key===r.key?{...x,amount:e.target.value}:x))}/>
        <Button variant="ghost" size="icon" aria-label={"حذف الدفعة " + (i+1)} disabled={locked} onClick={()=>setRows(old=>old.filter(x=>x.key!==r.key))}><Trash2 size={14}/></Button>
      </div>)}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={locked || rows.length>=600} onClick={add}><Plus size={14}/> إضافة دفعة</Button>
        <Button size="sm" variant="outline" disabled={locked || !rows.length || total===null || total<rows.length} onClick={()=>{if(total===null || !rows.length)return; const share=Math.floor(total/rows.length);setRows(old=>old.map((r,i)=>({...r,amount:((i===old.length-1?total-share*(old.length-1):share)/100).toFixed(2)})));}}>توزيع متساوٍ على الدفعات الحالية</Button>
      </div>
      {confirmApproval && <div className="border rounded-md p-3 text-sm space-y-2"><p>سيصبح هذا الجدول أساس توليد الاستحقاقات للعقد. لن يتم تسجيل أي حركة مالية الآن. لا يمكن استبدال استحقاقات سابقة.</p><Button disabled={!canApprove} onClick={()=>approve.mutate()}>تأكيد الاعتماد</Button><Button variant="outline" disabled={approve.isPending} onClick={()=>setConfirmApproval(false)}>رجوع</Button></div>}
      {!valid && <p role="alert" className="text-xs text-destructive">راجع التواريخ والمبالغ؛ لا يجوز تجاوز كامل قيمة العقد.</p>}
    </div>
    <DialogFooter className="shrink-0 border-t pt-3 gap-2 flex-row-reverse">
      <Button variant="outline" aria-label="إغلاق جدول الدفعات" onClick={onClose} disabled={save.isPending || approve.isPending}>إغلاق</Button>
      {canApprove && !confirmApproval && <Button variant="outline" onClick={()=>setConfirmApproval(true)}>اعتماد الجدول</Button>}
      {!viewer && !approved && <Button disabled={!valid || save.isPending || approve.isPending} onClick={()=>save.mutate()}>{save.isPending?"جارٍ الحفظ…":"حفظ مسودة"}</Button>}
    </DialogFooter>
  </>;
}

export function PaymentPlanDialog({ contract, onClose }: { contract: {id:number;contractNumber:string} | null; onClose:()=>void }) {
  const path = "/api/contracts/" + (contract?.id ?? 0) + "/payment-plans";
  const query = useQuery({queryKey:[path], queryFn:()=>customFetch<PlanResponse>(path), enabled:!!contract, staleTime:0});
  return <Dialog open={!!contract} onOpenChange={open=>{if(!open)onClose();}}>
    <DialogContent dir="rtl" className="sm:max-w-[620px] flex flex-col overflow-hidden">
      <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>جدول الدفعات — {contract?.contractNumber}</DialogTitle></DialogHeader>
      {query.isFetching ? <p className="text-sm p-3">جارٍ التحميل…</p> : query.isError ? <div className="p-3 space-y-2"><p role="alert" className="text-destructive text-sm">تعذر تحميل الجدول.</p><Button variant="outline" onClick={()=>query.refetch()}>إعادة المحاولة</Button></div> : query.data && contract ? <DraftEditor key={contract.id+":"+(query.data.latest?.revision??0)} data={query.data} contractId={contract.id} onClose={onClose}/> : null}
    </DialogContent>
  </Dialog>;
}
