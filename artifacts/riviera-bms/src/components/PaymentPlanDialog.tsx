import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/lib/permissions";
import { invalidateFinancial } from "@/lib/invalidate";
import { Plus, Trash2 } from "lucide-react";

type Method = "cash"|"cheque"|"bank_transfer"|"other";
const methods: {value:Method|"", label:string}[]=[{value:"",label:"غير محددة"},{value:"cash",label:"نقدي"},{value:"cheque",label:"شيك"},{value:"bank_transfer",label:"حوالة بنكية"},{value:"other",label:"أخرى"}];
type Row = { dueDate: string; amount: string; paymentMethod?: Method|null };
type PlanResponse = {
  agreement: { total: string; totalILS: string; currency: string; startDate: string; endDate: string };
  latest: { revision: number; status: string; total: string; currency: string } | null;
  active?: {revision:number; status:string} | null;
  hasHistory?: boolean;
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
  const [rows, setRows] = useState(() => data.installments.map((r, i) => ({ dueDate: r.dueDate, amount: r.amount, paymentMethod:r.paymentMethod??null, key: i })));
  const [nextKey, setNextKey] = useState(data.installments.length);
  const [revise,setRevise] = useState(false);
  const [autoOpen,setAutoOpen] = useState(false);
  const [autoCount,setAutoCount] = useState("");
  const [autoStart,setAutoStart] = useState(data.agreement.startDate);
  const [autoInterval,setAutoInterval] = useState("1");
  const [autoMethod,setAutoMethod] = useState<Method|"">("");
  const [autoError,setAutoError] = useState("");
  const qc = useQueryClient();
  const { toast } = useToast();
  const path = "/api/contracts/" + contractId + "/payment-plans";
  const total = cents(data.agreement.total);
  const sum = rows.reduce((n, r) => n + (cents(r.amount) ?? 0), 0);
  const valid = total !== null && Number.isSafeInteger(sum) && sum <= total && rows.every(r => {
    const amount = cents(r.amount);
    return amount !== null && amount > 0 && r.dueDate >= data.agreement.startDate && r.dueDate <= data.agreement.endDate;
  });
  const viewer = !usePermissions().canWrite;
  const save = useMutation({
    mutationFn: () => customFetch(path + "/draft", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedRevision: data.latest?.revision ?? 0, rows: rows.map(({dueDate,amount,paymentMethod}) => ({dueDate,amount,...(paymentMethod?{paymentMethod}:{})})) }) }),
    onSuccess: async () => { await invalidateFinancial(qc); toast({title:"تم حفظ مسودة جدول الدفعات"}); onClose(); },
    onError: (e: Error) => toast({ title:"تعذر الحفظ", description:e.message, variant:"destructive" }),
  });
  const [confirmApproval,setConfirmApproval] = useState(false);
  const approved = data.latest?.status === "approved";
  const unchanged = rows.length === data.installments.length && rows.every((r,i)=>r.dueDate===data.installments[i].dueDate && cents(r.amount)===cents(data.installments[i].amount) && (r.paymentMethod??null)===(data.installments[i].paymentMethod??null));
  const approve = useMutation({
    mutationFn: () => customFetch(path + "/approve", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({expectedRevision:data.latest?.revision})}),
    onSuccess: async () => {await invalidateFinancial(qc);toast({title:"تم اعتماد جدول الدفعات؛ توليد الاستحقاقات إجراء مستقل"});onClose();},
    onError:(e:Error)=>{setConfirmApproval(false);toast({title:"تعذر الاعتماد",description:e.message,variant:"destructive"});},
  });
  const locked = viewer || (!!data.active && !!data.hasHistory) || (approved && !revise) || save.isPending || approve.isPending;
  const remaining = total===null?0:total-sum;
  const buildRemaining = () => {
    setAutoError("");
    try {
      const count=Number(autoCount),interval=Number(autoInterval);
      if (!Number.isInteger(count)||count<1||rows.length+count>600||!Number.isInteger(interval)||interval<1||interval>12||remaining<count||!valid) throw new Error("راجع عدد الدفعات والمبلغ المتبقي والتواريخ");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(autoStart)) throw new Error("اختر تاريخ أول دفعة");
      const date=new Date(autoStart+"T00:00:00Z");
      if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==autoStart) throw new Error("تاريخ أول دفعة غير صالح");
      const day=date.getUTCDate(),year=date.getUTCFullYear(),month=date.getUTCMonth();
      const share=Math.floor(remaining/count);
      const generated=Array.from({length:count},(_,i)=>{
        const target=new Date(Date.UTC(year,month+i*interval,1));
        const maxDay=new Date(Date.UTC(target.getUTCFullYear(),target.getUTCMonth()+1,0)).getUTCDate();
        target.setUTCDate(Math.min(day,maxDay));
        const dueDate=target.toISOString().slice(0,10);
        if(dueDate<data.agreement.startDate||dueDate>data.agreement.endDate) throw new Error("تتجاوز الدفعات مدة العقد؛ عدّل العدد أو البداية أو الدورية");
        return {key:nextKey+i,dueDate,paymentMethod:autoMethod||null,amount:((i===count-1?remaining-share*(count-1):share)/100).toFixed(2)};
      });
      setRows(old=>[...old,...generated]);setNextKey(k=>k+count);setAutoOpen(false);
    } catch(e){setAutoError(e instanceof Error?e.message:"تعذّر التوزيع");}
  };
  const canApprove = !locked && unchanged && valid && rows.length>0 && sum===total && data.latest?.status==="draft" && !data.hasHistory;
  const add = () => {setRows(old => [...old, {key: nextKey, dueDate:data.agreement.startDate, amount:"", paymentMethod:null}]); setNextKey(k=>k+1);};
  return <>
    <div className="min-h-0 overflow-y-auto space-y-3 px-1 py-2">
      <div className="rounded-md border p-3 text-sm space-y-1">
        <div className="flex justify-between"><span>إجمالي العقد ({data.agreement.currency})</span><strong dir="ltr">{total === null ? "—" : money(total)}</strong></div>
        <div className="flex justify-between"><span>مجموع الدفعات</span><strong dir="ltr">{money(sum)}</strong></div>
        <div className="flex justify-between"><span>المتبقي للتوزيع</span><strong dir="ltr" className={sum > (total ?? 0) ? "text-destructive" : ""}>{total === null ? "—" : money(total-sum)}</strong></div>
      </div>
      <p className="text-xs text-muted-foreground">وسيلة الدفع هنا اتفاق فقط؛ لا تنشئ سند قبض أو شيكاً ولا تؤثر في السيولة.</p>
      <p className="text-xs text-muted-foreground">{approved ? "جدول معتمد — توليد الاستحقاقات إجراء مستقل، والتغييرات المالية تتطلب إجراءً موثقاً." : "احفظ المسودة أولاً ثم اعتمدها. الاعتماد لا يولّد استحقاقات ولا يقبض أموالاً."}</p>
      {approved && !viewer && !revise && !data.hasHistory && <Button variant="outline" size="sm" onClick={()=>setRevise(true)}>إعداد مراجعة جديدة للجدول</Button>}
      {data.hasHistory && <p className="text-xs text-muted-foreground">للعقد استحقاقات سابقة. لا يمكن اعتماد جدول بديل قبل تنفيذ مسار إعادة الجدولة المحاسبي.</p>}
      {data.active && !approved && <p className="text-xs text-muted-foreground">الإصدار المعتمد حالياً: {data.active.revision} — المسودة لا تغير الاستحقاقات.</p>}
      {approved && revise && <p role="status" className="text-xs text-muted-foreground">يبقى الجدول المعتمد سارياً حتى اعتماد المراجعة الجديدة. إذا وُجدت استحقاقات مولدة، سيرفض الخادم هذه العملية لحماية التاريخ المالي.</p>}
      {data.latest && <p className="text-xs text-muted-foreground">الإصدار {data.latest.revision} · {data.revisions.length} إصدار محفوظ</p>}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_40px] gap-2 text-xs text-muted-foreground"><span>تاريخ الدفعة</span><span>المبلغ ({data.agreement.currency})</span><span>وسيلة الدفع</span><span/></div>
      {rows.map((r,i) => <div key={r.key} className="grid grid-cols-[1fr_1fr_32px] gap-2 items-center">
        <Input type="date" dir="ltr" aria-label={"تاريخ الدفعة " + (i+1)} min={data.agreement.startDate} max={data.agreement.endDate} value={r.dueDate} disabled={locked} onChange={e=>setRows(old=>old.map(x=>x.key===r.key?{...x,dueDate:e.target.value}:x))}/>
        <Input inputMode="decimal" dir="ltr" aria-label={"مبلغ الدفعة " + (i+1)} value={r.amount} disabled={locked} onChange={e=>setRows(old=>old.map(x=>x.key===r.key?{...x,amount:e.target.value}:x))}/>
        <select className="h-9 min-w-0 w-full rounded-md border bg-background px-1 text-xs" aria-label={"وسيلة دفع الدفعة "+(i+1)} value={r.paymentMethod??""} disabled={locked} onChange={e=>setRows(old=>old.map(x=>x.key===r.key?{...x,paymentMethod:(e.target.value as Method)||null}:x))}>{methods.map(m=><option key={m.value} value={m.value}>{m.label}</option>)}</select>
        {!viewer && <Button variant="ghost" size="icon" aria-label={"حذف الدفعة " + (i+1)} disabled={locked} onClick={()=>setRows(old=>old.filter(x=>x.key!==r.key))}><Trash2 size={14}/></Button>}
      </div>)}
      {!viewer && <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={locked || rows.length>=600} onClick={add}><Plus size={14}/> إضافة دفعة</Button>
        <Button size="sm" variant="outline" disabled={locked || !rows.length || total===null || total<rows.length} onClick={()=>{if(total===null || !rows.length)return; const share=Math.floor(total/rows.length);setRows(old=>old.map((r,i)=>({...r,amount:((i===old.length-1?total-share*(old.length-1):share)/100).toFixed(2)})));}}>توزيع متساوٍ على الدفعات الحالية</Button>
      </div>}
      {!locked && <div className="rounded-md border p-3 space-y-2"><Button variant="outline" size="sm" aria-expanded={autoOpen} onClick={()=>{setAutoOpen(x=>!x);setAutoError("");}}>تقسيم المتبقي تلقائياً</Button>{autoOpen && <div className="space-y-2"><p className="text-xs text-muted-foreground">أدخل أي دفعات خاصة يدوياً أولاً. يوزع المساعد الباقي بالتساوي، مع تصحيح فرق التقريب في آخر دفعة. لا يحذف أو يعدّل الدفعات الموجودة.</p><div className="grid grid-cols-1 sm:grid-cols-3 gap-2"><label className="text-xs">عدد الدفعات<Input type="number" min={1} max={600-rows.length} value={autoCount} onChange={e=>setAutoCount(e.target.value)} aria-label="عدد الدفعات التلقائية"/></label><label className="text-xs">أول تاريخ<Input type="date" dir="ltr" min={data.agreement.startDate} max={data.agreement.endDate} value={autoStart} onChange={e=>setAutoStart(e.target.value)} aria-label="تاريخ أول دفعة تلقائية"/></label><label className="text-xs">الفاصل بالأشهر<Input type="number" min={1} max={12} value={autoInterval} onChange={e=>setAutoInterval(e.target.value)} aria-label="الفاصل بالأشهر"/></label><label className="text-xs">وسيلة الدفع<select className="h-9 w-full rounded-md border bg-background px-2" aria-label="وسيلة دفع الدفعات التلقائية" value={autoMethod} onChange={e=>setAutoMethod(e.target.value as Method|"")}>{methods.map(m=><option key={m.value} value={m.value}>{m.label}</option>)}</select></label></div>{autoError&&<p role="alert" className="text-xs text-destructive">{autoError}</p>}<Button size="sm" disabled={!valid||remaining<=0} onClick={buildRemaining}>إضافة الدفعات التلقائية</Button></div>}</div>}
      {!viewer && confirmApproval && <div className="border rounded-md p-3 text-sm space-y-2"><p>سيصبح هذا الجدول أساس توليد الاستحقاقات للعقد. لن يتم تسجيل أي حركة مالية الآن. لا يمكن استبدال استحقاقات سابقة.</p><Button disabled={!canApprove} onClick={()=>approve.mutate()}>تأكيد الاعتماد</Button><Button variant="outline" disabled={approve.isPending} onClick={()=>setConfirmApproval(false)}>رجوع</Button></div>}
      {!valid && <p role="alert" className="text-xs text-destructive">راجع التواريخ والمبالغ؛ لا يجوز تجاوز كامل قيمة العقد.</p>}
    </div>
    <DialogFooter className="shrink-0 border-t pt-3 gap-2 flex-row-reverse">
      <Button variant="outline" aria-label="إغلاق جدول الدفعات" onClick={onClose} disabled={save.isPending || approve.isPending}>إغلاق</Button>
      {canApprove && !confirmApproval && <Button variant="outline" onClick={()=>setConfirmApproval(true)}>اعتماد الجدول</Button>}
      {!viewer && (!approved || revise) && <Button disabled={locked || !valid || save.isPending || approve.isPending} onClick={()=>save.mutate()}>{save.isPending?"جارٍ الحفظ…":"حفظ مسودة"}</Button>}
    </DialogFooter>
  </>;
}

export function PaymentPlanDialog({ contract, onClose }: { contract: {id:number;contractNumber:string} | null; onClose:()=>void }) {
  const path = "/api/contracts/" + (contract?.id ?? 0) + "/payment-plans";
  const query = useQuery({queryKey:[path], queryFn:()=>customFetch<PlanResponse>(path), enabled:!!contract, staleTime:0});
  return <Dialog open={!!contract} onOpenChange={open=>{if(!open)onClose();}}>
    <DialogContent dir="rtl" className="sm:max-w-[760px] flex flex-col overflow-hidden">
      <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>جدول الدفعات — {contract?.contractNumber}</DialogTitle></DialogHeader>
      {query.isFetching ? <p className="text-sm p-3">جارٍ التحميل…</p> : query.isError ? <div className="p-3 space-y-2"><p role="alert" className="text-destructive text-sm">تعذر تحميل الجدول.</p><Button variant="outline" onClick={()=>query.refetch()}>إعادة المحاولة</Button></div> : query.data && contract ? <DraftEditor key={contract.id+":"+(query.data.latest?.revision??0)} data={query.data} contractId={contract.id} onClose={onClose}/> : null}
    </DialogContent>
  </Dialog>;
}
