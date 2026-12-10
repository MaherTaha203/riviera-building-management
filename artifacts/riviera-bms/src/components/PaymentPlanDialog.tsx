import { DirectReceiptPanel } from "@/components/DirectReceiptPanel";
import { InstallmentChequePanel } from "@/components/InstallmentChequePanel";
import { InitialPaymentSchedule,validInitialSchedule,type InitialSchedule } from "@/components/InitialPaymentSchedule";
import { useState,useRef,lazy,Suspense } from "react";
const CreditApplicationPanel=lazy(()=>import("./CreditApplicationPanel"));
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/lib/permissions";
import { invalidateFinancial } from "@/lib/invalidate";
import { PaymentDetailsFields,detailChoice,changeDetailChoice,validPaymentDetails,cleanPaymentDetails,paymentDetailsLabel,type PaymentDetails } from "@/components/PaymentDetails";
import { TableReportOutput } from "@/components/TableReportOutput";
import { Plus, Trash2 } from "lucide-react";

type Method = "cash"|"cheque"|"bank_transfer"|"other";
const methods: {value:Method|"", label:string}[]=[{value:"",label:"غير محددة"},{value:"cash",label:"نقدي"},{value:"cheque",label:"شيك"},{value:"bank_transfer",label:"حوالة بنكية"},{value:"other",label:"أخرى"}];
type Row = { dueDate: string; amount: string; paymentMethod?: Method|null;paymentDetails?:PaymentDetails|null };
type PlanResponse = {
  agreement: { total: string; totalILS: string; currency: string; startDate: string; endDate: string };
  latest: { revision: number; status: string; total: string; currency: string; revisionReason?:string|null;effectiveDate?:string|null } | null;
  active?: {revision:number; status:string} | null;
  hasHistory?: boolean;
  tenantId:number;
  activeInstallments:Array<{id:number;dueDate:string;amount:string;issued?:{id:number;amountILS:string;allocatedILS:string;status:string}|null}>;
  linkedCheques:Array<{installmentId:number;activeInstallmentId?:number|null;planRevision:number;chequeId:number;chequeNumber:string;chequeStatus:string;chequeCurrency?:string;agreedContractAmount?:string|null;replacesChequeId?:number|null;receiptVoucherId:number|null}>;
  scheduleRevisionBlocked?:boolean;
  canRescheduleProtectedTail?:boolean;
  canAmendProtectedTail?:boolean;
  linkReviewRequired?:boolean;
  issuedCharges?:Array<{id:number;dueDate:string;amountILS:string;allocatedILS:string;status:string}>;
  installments: Array<Row & { id: number; carriedChargeId?:number|null;issued?:{id:number;amountILS:string;allocatedILS:string;status:string}|null }>;
  revisions: Array<{ id: number; revision: number; status: string; createdAt: string; revisionReason?:string|null;effectiveDate?:string|null }>;
};

function cents(value: string): number | null {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const n = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(n) && n <= 99_999_999_999_999 ? n : null;
}
const money = (n: number) => (n / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function DraftEditor({ data, contractId, onClose }: { data: PlanResponse; contractId: number; onClose: () => void }) {
  const [rows, setRows] = useState<Array<Row&{key:number}>>(() => data.installments.map((r, i) => ({ dueDate: r.dueDate, amount: r.amount, paymentMethod:r.paymentMethod??null,paymentDetails:r.paymentDetails??null, key: i })));
  const [nextKey, setNextKey] = useState(data.installments.length);
  const [revise,setRevise] = useState(false);
  const [reschedule,setReschedule] = useState(false);
  const [amendment,setAmendment] = useState(false);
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
    return amount !== null && amount > 0 && r.dueDate >= data.agreement.startDate && r.dueDate <= data.agreement.endDate && validPaymentDetails(r.paymentDetails,r.amount);
  });
  const viewer = !usePermissions().canWrite;
  const save = useMutation({
    mutationFn: () => customFetch(path + "/draft", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedRevision: data.latest?.revision ?? 0, rows: rows.map(({dueDate,amount,paymentMethod,paymentDetails}) => ({dueDate,amount,...(paymentMethod?{paymentMethod}:{}),...(cleanPaymentDetails(paymentDetails)?{paymentDetails:cleanPaymentDetails(paymentDetails)}:{})})) }) }),
    onSuccess: async () => { await invalidateFinancial(qc); toast({title:"تم حفظ مسودة جدول الدفعات"}); onClose(); },
    onError: (e: Error) => toast({ title:"تعذر الحفظ", description:e.message, variant:"destructive" }),
  });
  const [confirmApproval,setConfirmApproval] = useState(false);
  const approved = data.latest?.status === "approved";
  const unchanged = rows.length === data.installments.length && rows.every((r,i)=>r.dueDate===data.installments[i].dueDate && cents(r.amount)===cents(data.installments[i].amount) && (r.paymentMethod??null)===(data.installments[i].paymentMethod??null) && JSON.stringify(cleanPaymentDetails(r.paymentDetails))===JSON.stringify(cleanPaymentDetails(data.installments[i].paymentDetails)));
  const approve = useMutation({
    mutationFn: () => customFetch(path + "/approve", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({expectedRevision:data.latest?.revision})}),
    onSuccess: async () => {await invalidateFinancial(qc);toast({title:"تم اعتماد جدول الدفعات؛ توليد الاستحقاقات إجراء مستقل"});onClose();},
    onError:(e:Error)=>{setConfirmApproval(false);toast({title:"تعذر الاعتماد",description:e.message,variant:"destructive"});},
  });
  const locked = viewer || !!data.scheduleRevisionBlocked || (!!data.hasHistory && !!data.active) || (approved && !revise) || save.isPending || approve.isPending;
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
  if(reschedule||amendment) return <RescheduleEditor economic={amendment} contractId={contractId} onBack={()=>{setReschedule(false);setAmendment(false);}} onClose={onClose}/>;
  return <>
    <div className="min-h-0 overflow-y-auto space-y-3 px-1 py-2">
      <div className="rounded-md border p-3 text-sm space-y-1">
        <div className="flex justify-between"><span>إجمالي العقد ({data.agreement.currency})</span><strong dir="ltr">{total === null ? "—" : money(total)}</strong></div>
        <div className="flex justify-between"><span>مجموع الدفعات</span><strong dir="ltr">{money(sum)}</strong></div>
        <div className="flex justify-between"><span>المتبقي للتوزيع</span><strong dir="ltr" className={sum > (total ?? 0) ? "text-destructive" : ""}>{total === null ? "—" : money(total-sum)}</strong></div>
      </div>
      <p className="text-xs text-muted-foreground">وسيلة الدفع هنا اتفاق فقط؛ لا تنشئ سند قبض أو شيكاً ولا تؤثر في السيولة.</p>
      <p className="text-xs text-muted-foreground">{approved ? "جدول معتمد — توليد الاستحقاقات إجراء مستقل، والتغييرات المالية تتطلب إجراءً موثقاً." : "احفظ المسودة أولاً ثم اعتمدها. الاعتماد لا يولّد استحقاقات ولا يقبض أموالاً."}</p>
      {data.active&&<InstallmentChequePanel contractId={contractId} tenantId={data.tenantId} currency={data.agreement.currency} activeRevision={data.active.revision} installments={data.activeInstallments??[]} links={data.linkedCheques??[]} reviewRequired={!!data.linkReviewRequired}/>}
      {data.active&&!data.linkReviewRequired&&<DirectReceiptPanel contractId={contractId} currency={data.agreement.currency} activeRevision={data.active.revision} rows={data.activeInstallments??[]}/>}
      {data.active&&!data.linkReviewRequired&&["ILS","USD","JOD"].includes(data.agreement.currency)&&<Suspense fallback={null}><CreditApplicationPanel contractId={contractId} currency={data.agreement.currency} activeRevision={data.active.revision} rows={data.activeInstallments??[]}/></Suspense>}
      {data.scheduleRevisionBlocked&&<p role="status" className="text-xs">تُحفظ هوية الدفعات المحمية؛ يمكن تعديل الجزء المستقبلي غير المحمي بعد المراجعة.</p>}
      {!viewer&&data.scheduleRevisionBlocked&&data.canRescheduleProtectedTail&&<Button variant="outline" size="sm" onClick={()=>setReschedule(true)}>تعديل الدفعات القادمة غير المرتبطة</Button>}
      {!viewer&&data.scheduleRevisionBlocked&&data.canAmendProtectedTail&&<Button variant="outline" size="sm" onClick={()=>setAmendment(true)}>ملحق مالي للدفعات غير المحمية</Button>}
      {approved && !viewer && !revise && !data.hasHistory && !data.scheduleRevisionBlocked && <Button variant="outline" size="sm" onClick={()=>setRevise(true)}>إعداد مراجعة جديدة للجدول</Button>}
      {data.hasHistory && <p className="text-xs text-muted-foreground">للعقد استحقاقات سابقة؛ يمكن مراجعة الدفعات غير المولدة دون تغيير الاستحقاقات الصادرة.</p>}
      {!viewer && !data.scheduleRevisionBlocked && <details className="rounded border p-2"><summary className="cursor-pointer text-sm font-medium">تغيير الاتفاق المالي</summary><div className="space-y-2 pt-2">{data.hasHistory&&<div><Button size="sm" variant="outline" onClick={()=>setReschedule(true)}>تعديل الدفعات القادمة</Button><p className="text-xs text-muted-foreground">توزيع الدفعات غير المولدة دون تغيير إجمالي الاتفاق.</p></div>}<div><Button size="sm" variant="outline" onClick={()=>setAmendment(true)}>تعديل قيمة العقد أو مدته</Button><p className="text-xs text-muted-foreground">ملحق مالي مع معاينة الأثر قبل الاعتماد.</p></div></div></details>}
      {data.active && !approved && <p className="text-xs text-muted-foreground">الإصدار المعتمد حالياً: {data.active.revision} — المسودة لا تغير الاستحقاقات.</p>}
      {approved && revise && <p role="status" className="text-xs text-muted-foreground">يبقى الجدول المعتمد سارياً حتى اعتماد المراجعة الجديدة. إذا وُجدت استحقاقات مولدة، سيرفض الخادم هذه العملية لحماية التاريخ المالي.</p>}
      {data.latest && <p className="text-xs text-muted-foreground">الإصدار {data.latest.revision} · {data.revisions.length} إصدار محفوظ {data.latest.effectiveDate&&<>· السريان {data.latest.effectiveDate}</>}{data.latest.revisionReason&&<> · {data.latest.revisionReason}</>}</p>}
      {approved&&unchanged&&data.latest&&<TableReportOutput title="جدول الدفعات المعتمد" filename={"contract-"+contractId+"-revision-"+data.latest.revision} context={"عقد #"+contractId+" · إصدار "+data.latest.revision+" · "+data.agreement.currency+" · "+(data.latest.effectiveDate??"")} headers={["التاريخ","المبلغ المتفق عليه","وسيلة الدفع","حالة الإصدار"]} rows={[...data.installments.map(r=>[r.dueDate,Number(r.amount),paymentDetailsLabel(r.paymentMethod,r.paymentDetails),r.issued?"استحقاق #"+r.issued.id:"غير مولدة"]),["الإجمالي",Number(data.agreement.total),"",""]]} note={(data.latest.revisionReason??"") + " — هذا جدول اتفاق وليس إثبات قبض. الأرصدة في كشف الحساب."}/>}
      {data.revisions.length>1&&<details className="text-xs border rounded-md p-2"><summary className="cursor-pointer">سجل الإصدارات</summary>{data.revisions.map(p=><div className="py-1 border-b last:border-0" key={p.id}>إصدار {p.revision} · {p.status==="approved"?"معتمد":p.status==="superseded"?"سابق":"مسودة"} · {p.effectiveDate??p.createdAt.slice(0,10)} {p.revisionReason??""}</div>)}</details>}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_40px] gap-2 text-xs text-muted-foreground"><span>تاريخ الدفعة</span><span>المبلغ ({data.agreement.currency})</span><span>وسيلة الدفع</span><span/></div>
      {rows.map((r,i) => <div key={r.key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_40px] gap-2 items-center">
        <Input type="date" dir="ltr" aria-label={"تاريخ الدفعة " + (i+1)} min={data.agreement.startDate} max={data.agreement.endDate} value={r.dueDate} disabled={locked} onChange={e=>setRows(old=>old.map(x=>x.key===r.key?{...x,dueDate:e.target.value}:x))}/>
        <Input inputMode="decimal" dir="ltr" aria-label={"مبلغ الدفعة " + (i+1)} value={r.amount} disabled={locked} onChange={e=>setRows(old=>old.map(x=>x.key===r.key?{...x,amount:e.target.value}:x))}/>
        <select className="h-9 min-w-0 w-full rounded-md border bg-background px-1 text-xs" aria-label={"وسيلة دفع الدفعة "+(i+1)} value={detailChoice(r.paymentMethod,r.paymentDetails)} disabled={locked} onChange={e=>{const d=changeDetailChoice(e.target.value,r.paymentDetails);setRows(old=>old.map(x=>x.key===r.key?{...x,paymentMethod:d.method,paymentDetails:d.details}:x));}}>{methods.map(m=><option key={m.value} value={m.value}>{m.label}</option>)}<option value="mixed">عدة وسائل</option></select>
        {!viewer && <Button variant="ghost" size="icon" aria-label={"حذف الدفعة " + (i+1)} disabled={locked} onClick={()=>setRows(old=>old.filter(x=>x.key!==r.key))}><Trash2 size={14}/></Button>}
        <div className="col-span-full"><PaymentDetailsFields index={i+1} method={r.paymentMethod} details={r.paymentDetails} amount={r.amount} currency={data.agreement.currency} disabled={locked} onChange={v=>setRows(old=>old.map(x=>x.key===r.key?{...x,paymentDetails:v}:x))}/></div>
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


type RescheduleContext={agreement:PlanResponse["agreement"];revision:number;activeRevision:number|null;locked:Array<Row&{carriedChargeId:number|null;carriedInstallmentId?:number|null}>;editable:Row[];remaining:string;minDate:string};
type ScheduleReview={reviewToken:string;effectiveDate:string;lockedCount:number;remaining:string;currency:string;before:Row[];after:Row[];previousTotal?:string;newTotal?:string;previousEndDate?:string;newEndDate?:string;recognitionAfter?:Array<{periodStart:string;periodEnd:string;amountILSCents:number}>};
function RescheduleEditor({contractId,onBack,onClose,economic}:{contractId:number;onBack:()=>void;onClose:()=>void;economic:boolean}){
  const path="/api/contracts/"+contractId+"/payment-plans/"+(economic?"amendment":"reschedule");
  const q=useQuery({queryKey:[path],queryFn:()=>customFetch<RescheduleContext>(path),staleTime:0});
  if(q.isFetching)return <p className="p-3 text-sm">جارٍ التحقق من الاستحقاقات…</p>;
  if(q.isError||!q.data)return <div className="space-y-3 p-3"><p role="alert" className="text-sm text-destructive">{q.error instanceof Error?q.error.message:"تعذر التحقق من إمكانية إعادة الجدولة"}</p><Button variant="outline" onClick={onBack}>رجوع إلى الجدول</Button></div>;
  return <RescheduleForm data={q.data} path={path} economic={economic} onBack={onBack} onClose={onClose}/>;
}
function RescheduleForm({data,path,onBack,onClose,economic}:{data:RescheduleContext;path:string;onBack:()=>void;onClose:()=>void;economic:boolean}){
  const [rows,setRows]=useState(()=>data.editable.map((r,i)=>({...r,key:i})));
  const [next,setNext]=useState(data.editable.length);
  const [reason,setReason]=useState("");
  const [remainingAmount,setRemainingAmount]=useState(data.remaining);
  const [newEndDate,setNewEndDate]=useState(data.agreement.endDate);
  const [effectiveDate,setEffectiveDate]=useState(data.minDate);
  const [review,setReview]=useState<ScheduleReview|null>(null);
  const [count,setCount]=useState("2");
  const [firstDate,setFirstDate]=useState(data.minDate);
  const [interval,setInterval]=useState("1");
  const [autoError,setAutoError]=useState("");
  const qc=useQueryClient(),{toast}=useToast();
  const {canWrite}=usePermissions();
  const total=cents(economic?remainingAmount:data.remaining)??0;
  const end=economic?newEndDate:data.agreement.endDate;
  const sum=rows.reduce((n,r)=>n+(cents(r.amount)??0),0);
  const valid=rows.length>0&&rows.length+data.locked.length<=600&&sum===total&&rows.every(r=>(cents(r.amount)??0)>0&&r.dueDate>=data.minDate&&r.dueDate<=end&&validPaymentDetails(r.paymentDetails,r.amount))&&total>0&&!!reason.trim()&&(!economic||(!!effectiveDate&&newEndDate>=data.agreement.endDate));
  const body=()=>({expectedRevision:data.revision,reason:reason.trim(),...(economic?{remainingAmount,newEndDate,effectiveDate}:{}),rows:rows.map(({dueDate,amount,paymentMethod,paymentDetails})=>({dueDate,amount,paymentMethod:paymentMethod??null,...(cleanPaymentDetails(paymentDetails)?{paymentDetails:cleanPaymentDetails(paymentDetails)}:{})}))});
  const preview=useMutation({mutationFn:()=>customFetch<ScheduleReview>(path+"/preview",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body())}),onSuccess:setReview,onError:(e:Error)=>toast({title:"تعذرت المراجعة",description:e.message,variant:"destructive"})});
  const apply=useMutation({mutationFn:()=>customFetch(path+"/apply",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...body(),reviewToken:review?.reviewToken})}),onSuccess:async()=>{await invalidateFinancial(qc);await qc.invalidateQueries({queryKey:[path]});toast({title:"تم اعتماد الإصدار الجديد"});onClose();},onError:(e:Error)=>{setReview(null);toast({title:"تعذر الاعتماد",description:e.message,variant:"destructive"});}});
  const busy=preview.isPending||apply.isPending||!canWrite;
  const edit=(key:number,patch:Partial<Row>)=>{setReview(null);setRows(old=>old.map(r=>r.key===key?{...r,...patch}:r));};
  const addAutomatic=()=>{
    setAutoError("");setReview(null);
    try{
      const n=Number(count),step=Number(interval),remaining=total-sum;
      if(!Number.isInteger(n)||n<1||n+rows.length+data.locked.length>600||!Number.isInteger(step)||step<1||step>12||remaining<n)throw new Error("راجع العدد والمبلغ المتبقي");
      const d=new Date(firstDate+"T00:00:00Z");
      if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==firstDate)throw new Error("تاريخ غير صالح");
      const share=Math.floor(remaining/n);
      const added=Array.from({length:n},(_,i)=>{const t=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+step*i,1));t.setUTCDate(Math.min(d.getUTCDate(),new Date(Date.UTC(t.getUTCFullYear(),t.getUTCMonth()+1,0)).getUTCDate()));const dueDate=t.toISOString().slice(0,10);if(dueDate<data.minDate||dueDate>end)throw new Error("تاريخ خارج المدة المتاحة");return {key:next+i,dueDate,amount:((i===n-1?remaining-share*(n-1):share)/100).toFixed(2),paymentMethod:null};});
      setRows(old=>[...old,...added]);setNext(k=>k+n);
    }catch(e){setAutoError(e instanceof Error?e.message:"تعذر التقسيم");}
  };
  return <>
    <div className="min-h-0 overflow-y-auto space-y-3 px-1 py-2" data-testid="prospective-reschedule">
      <h3 className="font-semibold">{economic?"ملحق القيمة والمدة":"إعادة جدولة الدفعات غير المولدة"}</h3>
      <p className="text-xs text-muted-foreground">تظل الاستحقاقات الصادرة وتخصيصاتها وقيودها كما هي. {economic?"يعدل الملحق قيمة الفترات غير المولدة أو يمدد المدة، ولا يسجل قبضاً أو صرفاً.":"لا يغير هذا الإجراء مبلغ العقد ولا يسجل قبضاً أو صرفاً."}</p>
      {economic&&<div className="grid grid-cols-1 sm:grid-cols-3 gap-2 border rounded-md p-3"><label className="text-xs">قيمة الدفعات غير المولدة الجديدة (₪)<Input dir="ltr" inputMode="decimal" value={remainingAmount} disabled={busy} onChange={e=>{setRemainingAmount(e.target.value);setReview(null);}}/></label><label className="text-xs">تاريخ السريان<Input type="date" dir="ltr" value={effectiveDate} disabled={busy} onChange={e=>{setEffectiveDate(e.target.value);setReview(null);}}/></label><label className="text-xs">نهاية العقد الجديدة<Input type="date" dir="ltr" min={data.agreement.endDate} value={newEndDate} disabled={busy} onChange={e=>{setNewEndDate(e.target.value);setReview(null);}}/></label><p className="text-xs text-muted-foreground sm:col-span-3">يُوزع الفرق بالتساوي على فترات الاعتراف غير المولدة بعد تاريخ السريان؛ يعرض النظام القيم قبل الاعتماد.</p></div>}
      <div className="rounded-md border p-3 text-sm space-y-1"><div>الاستحقاقات المثبتة: {data.locked.length}</div><div className="flex justify-between"><span>المبلغ غير المولد ({data.agreement.currency})</span><strong dir="ltr">{money(total)}</strong></div><div className="flex justify-between"><span>المتبقي للتوزيع</span><strong dir="ltr">{money(total-sum)}</strong></div></div>
      <details className="rounded-md border p-2 text-xs"><summary className="cursor-pointer">عرض الاستحقاقات المثبتة (للقراءة فقط)</summary>{data.locked.map(r=><div className="flex flex-wrap justify-between gap-2 py-1" key={r.carriedChargeId??r.carriedInstallmentId??r.dueDate}><span dir="ltr">{r.dueDate}</span><span dir="ltr">{r.amount}</span><span>{r.carriedChargeId!=null?"استحقاق #"+r.carriedChargeId:"دفعة محمية #"+r.carriedInstallmentId}</span></div>)}</details>
      {rows.map((r,i)=><div key={r.key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_40px] gap-2 items-center"><Input type="date" dir="ltr" min={data.minDate} max={end} aria-label={"تاريخ الدفعة الجديدة "+(i+1)} value={r.dueDate} disabled={busy} onChange={e=>edit(r.key,{dueDate:e.target.value})}/><Input dir="ltr" inputMode="decimal" aria-label={"مبلغ الدفعة الجديدة "+(i+1)} value={r.amount} disabled={busy} onChange={e=>edit(r.key,{amount:e.target.value})}/><select className="h-9 min-w-0 rounded-md border bg-background text-xs" aria-label={"وسيلة الدفعة الجديدة "+(i+1)} value={detailChoice(r.paymentMethod,r.paymentDetails)} disabled={busy} onChange={e=>{const d=changeDetailChoice(e.target.value,r.paymentDetails);edit(r.key,{paymentMethod:d.method,paymentDetails:d.details});}}>{methods.map(m=><option key={m.value} value={m.value}>{m.label}</option>)}<option value="mixed">عدة وسائل</option></select><Button size="icon" variant="ghost" disabled={busy} aria-label={"حذف الدفعة الجديدة "+(i+1)} onClick={()=>{setReview(null);setRows(old=>old.filter(x=>x.key!==r.key));}}><Trash2 size={16}/></Button><div className="col-span-full"><PaymentDetailsFields index={i+1} method={r.paymentMethod} details={r.paymentDetails} amount={r.amount} currency={data.agreement.currency} disabled={busy} onChange={v=>edit(r.key,{paymentDetails:v})}/></div></div>)}
      <div className="flex flex-wrap gap-2"><Button variant="outline" size="sm" disabled={busy||rows.length+data.locked.length>=600} onClick={()=>{setReview(null);setRows(old=>[...old,{key:next,dueDate:data.minDate,amount:"",paymentMethod:null}]);setNext(n=>n+1);}}>إضافة دفعة جديدة</Button><Button size="sm" variant="outline" disabled={busy||!rows.length} onClick={()=>{setRows([]);setReview(null);}}>إفراغ الدفعات غير المولدة</Button></div>
      <details className="border rounded-md p-2 space-y-2"><summary className="cursor-pointer text-sm">تقسيم المتبقي تلقائياً</summary><div className="grid sm:grid-cols-3 gap-2"><label className="text-xs">العدد<Input type="number" value={count} onChange={e=>setCount(e.target.value)}/></label><label className="text-xs">البداية<Input type="date" value={firstDate} min={data.minDate} max={end} onChange={e=>setFirstDate(e.target.value)}/></label><label className="text-xs">الفاصل بالأشهر<Input type="number" value={interval} onChange={e=>setInterval(e.target.value)}/></label></div>{autoError&&<p role="alert" className="text-xs text-destructive">{autoError}</p>}<Button size="sm" disabled={busy||total<=sum} onClick={addAutomatic}>إضافة التقسيم</Button></details>
      <label className="block text-sm">سبب التعديل<Input value={reason} maxLength={1000} disabled={busy} onChange={e=>{setReason(e.target.value);setReview(null);}}/></label>
      {review&&<div className="border rounded-md p-3 text-sm space-y-2" data-testid="reschedule-review"><strong>مراجعة قبل الاعتماد</strong>{economic&&<><p>إجمالي العقد: {review.previousTotal} ← {review.newTotal} ₪</p><p>النهاية: {review.previousEndDate} ← {review.newEndDate}</p><details className="text-xs"><summary>فترات الاعتراف المقترحة</summary>{review.recognitionAfter?.map(p=><div key={p.periodStart} className="flex justify-between gap-2"><span dir="ltr">{p.periodStart} — {p.periodEnd}</span><span dir="ltr">{money(p.amountILSCents)}</span></div>)}</details></>}<p>تاريخ السريان: {review.effectiveDate} · {review.lockedCount} استحقاقات تبقى ثابتة · {review.before.length} دفعات سابقة ← {review.after.length} جديدة</p><div className="grid sm:grid-cols-2 gap-3">{[{title:"قبل",items:review.before},{title:"بعد",items:review.after}].map(g=><div key={g.title}><strong>{g.title}</strong>{g.items.map((r,i)=><div key={i} className="flex justify-between gap-1 text-xs"><span dir="ltr">{r.dueDate}</span><span dir="ltr">{r.amount}</span></div>)}</div>)}</div><p className="text-xs text-muted-foreground">لا تغيير في الأرصدة أو القيود الحالية.</p></div>}
    </div>
    <DialogFooter className="shrink-0 border-t pt-3 gap-2"><Button variant="outline" disabled={busy&&canWrite} onClick={onBack}>رجوع إلى الجدول</Button><Button disabled={busy||!valid} onClick={()=>review?apply.mutate():preview.mutate()}>{review?(economic?"تأكيد اعتماد الملحق":"تأكيد إعادة الجدولة"):"معاينة التعديل"}</Button></DialogFooter>
  </>;
}

function UnifiedAgreementEditor({data,contractId,onClose}:{data:PlanResponse;contractId:number;onClose:()=>void}){
 const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient(),lock=useRef(false);
 const [section,setSection]=useState<"schedule"|"reschedule"|"amendment">("schedule");
 const [plan,setPlan]=useState<InitialSchedule>(()=>({mode:data.installments.length?"manual":"",rows:data.installments.map((r,i)=>({key:i+1,dueDate:r.dueDate,amount:r.amount,method:r.paymentMethod??"",paymentDetails:r.paymentDetails??null}))}));
 const [review,setReview]=useState(false),[uncertain,setUncertain]=useState(false);
 const path="/api/contracts/"+contractId+"/payment-plans",a=data.agreement;
 const valid=validInitialSchedule(plan,a.total,a.startDate,a.endDate);
 const save=useMutation({mutationFn:()=>customFetch(path+"/replace",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({expectedRevision:data.latest?.revision??0,rows:plan.rows.map(r=>({dueDate:r.dueDate,amount:r.amount,paymentMethod:r.method||null,paymentDetails:cleanPaymentDetails(r.paymentDetails)}))})}),onSuccess:async()=>{await invalidateFinancial(qc);toast({title:"تم اعتماد اتفاق الدفعات"});onClose();},onError:(e:any)=>{if(![400,401,403,404,409,422,429].includes(Number(e?.status)))setUncertain(true);toast({title:"تعذر الحفظ",description:e.message,variant:"destructive"});},onSettled:()=>{lock.current=false;setReview(false);}});
 if(section!=="schedule")return <RescheduleEditor economic={section==="amendment"} contractId={contractId} onBack={()=>setSection("schedule")} onClose={onClose}/>;
 const issued=data.issuedCharges??[];
 return <>
  <div className="min-h-0 overflow-y-auto space-y-3 p-1" data-testid="unified-agreement-editor">
   <div className="flex flex-wrap items-center justify-between rounded border p-2 text-sm"><span>إجمالي الاتفاق ({a.currency})</span><strong dir="ltr">{a.total}</strong></div>
   {data.active&&<InstallmentChequePanel contractId={contractId} tenantId={data.tenantId} currency={data.agreement.currency} activeRevision={data.active.revision} installments={data.activeInstallments??[]} links={data.linkedCheques??[]} reviewRequired={!!data.linkReviewRequired}/>}
      {data.active&&!data.linkReviewRequired&&<DirectReceiptPanel contractId={contractId} currency={data.agreement.currency} activeRevision={data.active.revision} rows={data.activeInstallments??[]}/>}
      {data.active&&!data.linkReviewRequired&&["ILS","USD","JOD"].includes(data.agreement.currency)&&<Suspense fallback={null}><CreditApplicationPanel contractId={contractId} currency={data.agreement.currency} activeRevision={data.active.revision} rows={data.activeInstallments??[]}/></Suspense>}
   {data.scheduleRevisionBlocked?<div className="rounded border p-3 space-y-1 text-sm"><strong>جدول الدفعات محمي</strong>{canWrite&&data.canRescheduleProtectedTail&&<Button size="sm" variant="outline" onClick={()=>setSection("reschedule")}>تعديل الدفعات القادمة غير المرتبطة</Button>}{canWrite&&data.canAmendProtectedTail&&<Button size="sm" variant="outline" onClick={()=>setSection("amendment")}>ملحق مالي للدفعات غير المحمية</Button>}<p>ارتباطات الدفعات وتسوياتها محفوظة. استخدم سجل التحصيل للشيكات، ولا تستبدل الجدول.</p>{(data.activeInstallments??[]).map(r=><div key={r.id} className="flex justify-between text-xs"><span dir="ltr">{r.dueDate}</span><span dir="ltr">{r.amount} {a.currency}</span></div>)}</div>:data.hasHistory?<>{data.latest?.status==="approved"&&data.installments.length>0&&<div className="rounded border p-2 space-y-1"><strong className="text-sm">جدول الدفعات المعتمد</strong>{data.installments.map((r,i)=><div key={i} className="border-b py-1 text-xs"><div className="flex justify-between"><span dir="ltr">{r.dueDate}</span><strong dir="ltr">{r.amount} {a.currency}</strong></div><p className="text-muted-foreground">{paymentDetailsLabel(r.paymentMethod,r.paymentDetails)}</p></div>)}</div>}<p className="text-xs text-muted-foreground">الاستحقاقات الصادرة مثبتة. يمكن تعديل الدفعات غير المولدة فقط أو استخدام ملحق القيمة والمدة ضمن الشروط المحاسبية.</p><div className="rounded border p-2 space-y-1"><strong className="text-sm">الاستحقاقات الصادرة ({issued.length})</strong>{issued.map(r=><div key={r.id} className="grid grid-cols-4 gap-2 text-xs border-b py-1"><span dir="ltr">{r.dueDate}</span><span dir="ltr">{r.amountILS} ₪</span><span dir="ltr">مسدد {r.allocatedILS} ₪</span><span>{r.status==="settled"?"مسدد":"مفتوح"}</span></div>)}</div>{canWrite&&<details className="rounded border p-3"><summary className="cursor-pointer font-medium text-sm">تغيير الاتفاق المالي</summary><div className="space-y-3 mt-3"><div><Button size="sm" variant="outline" onClick={()=>setSection("reschedule")}>تعديل الدفعات القادمة</Button><p className="text-xs text-muted-foreground mt-1">تغيير تواريخ وتوزيع الدفعات التي لم تصدر دون تغيير إجمالي الاتفاق.</p></div><div><Button size="sm" variant="outline" onClick={()=>setSection("amendment")}>تعديل قيمة العقد أو مدته</Button><p className="text-xs text-muted-foreground mt-1">ملحق مالي مع مراجعة الأثر قبل الاعتماد.</p></div></div></details>}</>:<><InitialPaymentSchedule value={plan} onChange={setPlan} total={a.total} start={a.startDate} end={a.endDate} currency={a.currency} disabled={!canWrite||review||save.isPending||uncertain}/>{canWrite&&data.active&&!review&&!save.isPending&&<Button size="sm" variant="outline" onClick={()=>setSection("amendment")}>ملحق القيمة والمدة</Button>}</>}
   {review&&<div className="border rounded p-3 text-sm" data-testid="agreement-review"><strong>مراجعة اتفاق الدفعات</strong><p>{plan.rows.length} دفعات · {a.total} {a.currency}. سيتم حفظ إصدار معتمد واحد دون قبض أو توليد استحقاقات.</p></div>}
   {uncertain&&<p role="alert" className="text-destructive text-sm">نتيجة الحفظ غير مؤكدة؛ أغلق النموذج وراجع الجدول قبل المحاولة.</p>}
  </div>
  <DialogFooter className="shrink-0 border-t pt-3 gap-2"><Button variant="outline" disabled={save.isPending} onClick={onClose}>إغلاق</Button>{!data.hasHistory&&!data.scheduleRevisionBlocked&&canWrite&&<><Button disabled={!valid||save.isPending||uncertain} onClick={()=>{if(!review){setReview(true);return;}if(lock.current)return;lock.current=true;save.mutate();}}>{review?"تأكيد حفظ الجدول":"مراجعة وحفظ الجدول"}</Button>{review&&<Button variant="outline" disabled={save.isPending} onClick={()=>setReview(false)}>رجوع للتعديل</Button>}</>}</DialogFooter>
 </>;
}

export function InlinePaymentPlan({contractId,onClose}:{contractId:number;onClose:()=>void}){
  const path="/api/contracts/"+contractId+"/payment-plans";
  const query=useQuery({queryKey:[path],queryFn:()=>customFetch<PlanResponse>(path),staleTime:0});
  if(query.isFetching)return <p className="p-3 text-sm">جارٍ تحميل اتفاق الدفعات…</p>;
  if(query.isError||!query.data)return <div className="p-3 space-y-2"><p role="alert" className="text-destructive text-sm">تعذر تحميل الجدول.</p><Button variant="outline" onClick={()=>query.refetch()}>إعادة المحاولة</Button><Button variant="outline" onClick={onClose}>إغلاق</Button></div>;
  return <UnifiedAgreementEditor key={contractId+":"+(query.data.latest?.revision??0)} data={query.data} contractId={contractId} onClose={onClose}/>;
}

export function PaymentPlanDialog({ contract, onClose }: { contract: {id:number;contractNumber:string} | null; onClose:()=>void }) {
  const path = "/api/contracts/" + (contract?.id ?? 0) + "/payment-plans";
  const query = useQuery({queryKey:[path], queryFn:()=>customFetch<PlanResponse>(path), enabled:!!contract, staleTime:0});
  return <Dialog open={!!contract} onOpenChange={open=>{if(!open)onClose();}}>
    <DialogContent dir="rtl" className="sm:max-w-[760px] flex flex-col overflow-hidden">
      <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>اتفاق الدفعات — {contract?.contractNumber}</DialogTitle></DialogHeader>
      {query.isFetching ? <p className="text-sm p-3">جارٍ التحميل…</p> : query.isError ? <div className="p-3 space-y-2"><p role="alert" className="text-destructive text-sm">تعذر تحميل الجدول.</p><Button variant="outline" onClick={()=>query.refetch()}>إعادة المحاولة</Button></div> : query.data && contract ? <DraftEditor key={contract.id+":"+(query.data.latest?.revision??0)} data={query.data} contractId={contract.id} onClose={onClose}/> : null}
    </DialogContent>
  </Dialog>;
}
