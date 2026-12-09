import {useState} from "react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Label} from "@/components/ui/label";
import {formatAmount} from "@/lib/format";
import {PaymentDetailsFields,detailChoice,changeDetailChoice,validPaymentDetails,type PaymentDetails} from "@/components/PaymentDetails";
import {Plus,Trash2} from "lucide-react";

export type Method=""|"cash"|"cheque"|"bank_transfer"|"other";
export type InitialRow={key:number;dueDate:string;amount:string;method:Method;paymentDetails?:PaymentDetails|null};
export type InitialSchedule={mode:""|"auto"|"manual"|"mixed";rows:InitialRow[]};
export const emptyInitialSchedule=():InitialSchedule=>({mode:"",rows:[]});
const methods=[["","تحدد لاحقاً"],["cash","نقدي"],["cheque","شيك"],["bank_transfer","حوالة بنكية"],["other","أخرى"]];
const cents=(v:string)=>/^\d+(\.\d{1,2})?$/.test(v)&&Number.isSafeInteger(Math.round(Number(v)*100))?Math.round(Number(v)*100):null;
export const isDay=(v:string)=>/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
export function validInitialSchedule(value:InitialSchedule,total:string,start:string,end:string){
  const n=cents(total);
  return !!value.mode&&n!==null&&n>0&&n<=99999999999999&&isDay(start)&&isDay(end)&&start<=end&&value.rows.length>0&&value.rows.length<=600&&value.rows.every(r=>(cents(r.amount)??0)>0&&isDay(r.dueDate)&&r.dueDate>=start&&r.dueDate<=end&&validPaymentDetails(r.paymentDetails,r.amount))&&value.rows.reduce((s,r)=>s+(cents(r.amount)??0),0)===n;
}
function dateAt(start:string,offset:number){
  const date=new Date(start+"T00:00:00Z"),day=date.getUTCDate();
  const d=new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+offset,1));
  d.setUTCDate(Math.min(day,new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate()));
  return d.toISOString().slice(0,10);
}
export function InitialPaymentSchedule({value,onChange,total,start,end,currency,disabled=false}:{value:InitialSchedule;onChange:(v:InitialSchedule)=>void;total:string;start:string;end:string;currency:string;disabled?:boolean}){
  const [step,setStep]=useState(1),[first,setFirst]=useState(""),[method,setMethod]=useState<Method>(""),[error,setError]=useState("");
  const [nextKey,setNextKey]=useState(()=>Math.max(0,...value.rows.map(r=>r.key))+1);
  const sum=value.rows.reduce((n,r)=>n+(cents(r.amount)??0),0),all=cents(total)??0,remaining=all-sum;
  const actualFirst=first||start;
  const edit=(key:number,patch:Partial<InitialRow>)=>{setError("");onChange({...value,rows:value.rows.map(r=>r.key===key?{...r,...patch}:r)});};
  function generate(mode:"replace"|"append"|"manual"){
    setError("");
    if(!isDay(actualFirst)||!isDay(start)||!isDay(end)||actualFirst<start||actualFirst>end){setError("حدد مدة العقد وتاريخ أول دفعة ضمنها.");return;}
    const ds:string[]=[];
    for(let i=0;i<=600;i++){const d=dateAt(actualFirst,i*(mode==="manual"?1:step));if(d>end)break;ds.push(d);}
    const keep=mode==="append"?value.rows:[];
    // Mixed generation does not duplicate the date of a manually entered row.
    const dates=ds.filter(d=>mode!=="append"||!keep.some(r=>r.dueDate===d));
    const available=mode==="append"?remaining:all;
    if(!dates.length||dates.length+keep.length>600||available<dates.length){setError("راجع عدد الدفعات والمبلغ المتبقي.");return;}
    if(mode!=="append"&&value.rows.length&&!window.confirm("سيتم استبدال الدفعات الحالية بالتقسيم الجديد. هل تتابع؟"))return;
    const share=Math.floor(available/dates.length);
    const generated=dates.map((dueDate,i)=>({key:nextKey+i,dueDate,amount:((i===dates.length-1?available-share*(dates.length-1):share)/100).toFixed(2),method}));
    setNextKey(k=>k+generated.length);onChange({...value,rows:[...keep,...generated].sort((a,b)=>a.dueDate.localeCompare(b.dueDate))});
  }
  return <section className="space-y-2 rounded-md border p-3" data-testid="initial-payment-schedule">
    <h3 className="text-sm font-semibold">اتفاق الدفعات</h3>
    <div className="flex flex-wrap gap-1.5">{([{v:"auto",l:"تلقائي"},{v:"manual",l:"يدوي"},{v:"mixed",l:"مختلط"}] as const).map(m=><Button key={m.v} size="sm" type="button" disabled={disabled} variant={value.mode===m.v?"default":"outline"} aria-pressed={value.mode===m.v} onClick={()=>{setError("");onChange({...value,mode:m.v});}}>{m.l}</Button>)}</div>
    {!value.mode?<p className="text-xs text-muted-foreground">اختر طريقة تقسيم الدفعات أولاً.</p>:<>
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
      <label className="text-xs">أول موعد للدفع<Input aria-label="أول موعد للدفع" type="date" dir="ltr" value={actualFirst} min={start} max={end} disabled={disabled} onChange={e=>setFirst(e.target.value)}/></label>
      <label className="text-xs">دورية التقسيم<select aria-label="دورية التقسيم" className="h-9 w-full rounded-md border bg-background px-2" disabled={disabled||value.mode==="manual"} value={step} onChange={e=>setStep(Number(e.target.value))}><option value={1}>شهري</option><option value={3}>ربع سنوي</option><option value={6}>نصف سنوي</option><option value={12}>سنوي</option></select></label>
      <label className="text-xs">وسيلة الدفع الافتراضية<select aria-label="وسيلة الدفع الافتراضية" className="h-9 w-full rounded-md border bg-background px-2" value={method} disabled={disabled} onChange={e=>setMethod(e.target.value as Method)}>{methods.map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
    </div>
    <div className="flex flex-wrap gap-2">
      {value.mode==="auto"?<Button type="button" size="sm" variant="outline" disabled={disabled} onClick={()=>generate("replace")}>توليد الدفعات</Button>:<>
      {value.mode==="manual"&&<Button type="button" size="sm" variant="outline" disabled={disabled} onClick={()=>generate("manual")}>إعداد أشهر العقد</Button>}
      <Button type="button" size="sm" variant="outline" disabled={disabled||value.rows.length>=600} onClick={()=>{onChange({...value,rows:[...value.rows,{key:nextKey,dueDate:actualFirst,amount:"",method}]});setNextKey(k=>k+1);}}><Plus size={14}/>إضافة دفعة</Button>
      {value.mode==="mixed"&&<Button type="button" size="sm" variant="outline" disabled={disabled} onClick={()=>generate("append")}>تقسيم المتبقي تلقائياً</Button>}</>}
    </div>
    <div className="grid grid-cols-3 gap-2 text-xs bg-muted/40 rounded-md p-2" aria-live="polite"><div>عدد الدفعات<strong className="block text-sm">{value.rows.length}</strong></div><div>مجموع الدفعات<strong className="block ltr-nums text-sm">{formatAmount(sum/100,currency)}</strong></div><div>المتبقي للتوزيع<strong className={remaining===0?"block text-sm ltr-nums text-primary":"block text-sm ltr-nums text-destructive"}>{formatAmount(remaining/100,currency)}</strong></div></div>
    <div className="space-y-2">{value.rows.map((r,i)=><div key={r.key} className="border rounded-md p-2 space-y-1.5" data-testid="initial-payment-row">
      <div className="flex items-center justify-between"><span className="text-xs font-medium">الدفعة {i+1}</span>{value.mode!=="auto"&&<Button type="button" variant="ghost" size="icon" className="h-7 w-7" aria-label={"حذف الدفعة "+(i+1)} disabled={disabled} onClick={()=>onChange({...value,rows:value.rows.filter(x=>x.key!==r.key)})}><Trash2 size={14}/></Button>}</div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
      <label className="text-xs">التاريخ<Input type="date" dir="ltr" min={start} max={end} value={r.dueDate} aria-label={"تاريخ الدفعة "+(i+1)} disabled={disabled||value.mode==="auto"} onChange={e=>edit(r.key,{dueDate:e.target.value})}/></label>
      <label className="text-xs">المبلغ ({currency})<Input dir="ltr" inputMode="decimal" value={r.amount} aria-label={"مبلغ الدفعة "+(i+1)} disabled={disabled||value.mode==="auto"} onChange={e=>edit(r.key,{amount:e.target.value})}/></label>
      <label className="text-xs">وسيلة الدفع<select className="h-9 w-full rounded-md border bg-background px-2" aria-label={"وسيلة دفع الدفعة "+(i+1)} disabled={disabled} value={detailChoice(r.method||null,r.paymentDetails)} onChange={e=>{const x=changeDetailChoice(e.target.value,r.paymentDetails);edit(r.key,{method:x.method??"",paymentDetails:x.details});}}>{methods.map(([v,l])=><option key={v} value={v}>{l}</option>)}<option value="mixed">عدة وسائل</option></select></label></div>
      <PaymentDetailsFields index={i+1} method={r.method||null} details={r.paymentDetails} amount={r.amount} currency={currency} disabled={disabled} onChange={v=>edit(r.key,{paymentDetails:v})}/>
    </div>)}</div>
    {error&&<p role="alert" className="text-xs text-destructive">{error}</p>}
    <p className="text-xs text-muted-foreground">{validInitialSchedule(value,total,start,end)?"الدفعات مطابقة لقيمة العقد.":"راجع المجموع والتواريخ؛ يجب مطابقة كامل قيمة العقد."}</p>
    </>}
  </section>;
}
