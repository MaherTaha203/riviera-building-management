import { usePermissions } from "@/lib/permissions";
import { useRef,useState } from "react";
import { useQueryClient,useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Dialog,DialogContent,DialogHeader,DialogTitle,DialogFooter,DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { invalidateFinancial } from "@/lib/invalidate";
import { parseDecimal } from "@/lib/form-values";
import { formatAmount,formatDate } from "@/lib/format";
import { useToast } from "@/hooks/use-toast";

type Charge={id:number;tenantName?:string;dueDate:string;amountILS:number;allocatedILS:number};
type Event={id:number;deltaILS:string;effectiveDate:string;reason:string;afterILS:string};
export function useChargeAdjustmentHistory(id?:number) {
  const path="/api/rent-charges/"+id+"/adjustments";
  return useQuery({queryKey:[path],queryFn:()=>customFetch<Event[]>(path),enabled:id!==undefined});
}
export function ChargeAdjustmentHistory({events}:{events?:Event[]}) {
  if(!events?.length)return null;
  return <div className="text-xs space-y-1 border-t pt-2"><strong>سجل التعديلات السابقة</strong>{events.map(e=><div key={e.id}>{formatDate(e.effectiveDate)} · {Number(e.deltaILS)<0?"خصم":"إضافة"} {formatAmount(Math.abs(Number(e.deltaILS)),"ILS")} · {e.reason}</div>)}</div>;
}
export function ChargeAdjustmentDialog({charge,onClose}:{charge:Charge;onClose:()=>void}) {
  const { canWrite } = usePermissions();
  const [kind,setKind]=useState<"discount"|"addition">("discount");
  const [amount,setAmount]=useState("");
  const [date,setDate]=useState(()=>new Date().toISOString().slice(0,10));
  const [reason,setReason]=useState("");
  const [review,setReview]=useState(false);
  const [pending,setPending]=useState(false);
  const [uncertain,setUncertain]=useState(false);
  const [error,setError]=useState("");
  const lock=useRef(false);
  const key=useRef<string|null>(null);
  const qc=useQueryClient(),{toast}=useToast();
  const path="/api/rent-charges/"+charge.id+"/adjustments";
  const history=useChargeAdjustmentHistory(charge.id);
  const cents=parseDecimal(amount,2,12);
  const before=Math.round(charge.amountILS*100), paid=Math.round(charge.allocatedILS*100);
  const delta=cents===null?0:Number(cents)*(kind==="discount"?-1:1);
  const after=before+delta, surplus=Math.max(0,paid-after);
  const valid=cents!==null&&cents>0n&&Number.isSafeInteger(after)&&after>=0&&after<=99_999_999_999_999&&date!==""&&date<=new Date().toISOString().slice(0,10)&&reason.trim().length>0&&reason.trim().length<=1000&&!history.isError&&!history.isFetching;
  const money=(n:number)=>formatAmount(n/100,"ILS");
  const disabled=!canWrite||pending||uncertain||review;
  const submit=async()=>{
    if(!canWrite||lock.current||!review||!valid||uncertain)return;
    lock.current=true;setPending(true);setError("");
    try{
      key.current??=crypto.randomUUID();
      await customFetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({requestKey:key.current,effectiveDate:date,reason:reason.trim(),deltaCents:delta,expectedAmountCents:before,expectedAllocatedCents:paid})});
      toast({title:"تم تسجيل التعديل المالي"});
      await invalidateFinancial(qc);
      onClose();
    }catch(e:unknown){
      const status=typeof e==="object"&&e!==null&&"status" in e?Number(e.status):0;
      setError(e instanceof Error?e.message:"تعذر تنفيذ العملية");
      setUncertain(![400,401,403,404,409,422,429].includes(status));setReview(false);
    }finally{lock.current=false;setPending(false)}
  };
  if (!canWrite) return null;
  return <Dialog open onOpenChange={open=>{if(!open&&!lock.current)onClose();}}>
    <DialogContent dir="rtl" className="sm:max-w-[480px] flex flex-col overflow-hidden">
      <DialogHeader><DialogTitle>تعديل مالي على المستأجر</DialogTitle><DialogDescription>{charge.tenantName??"المستأجر"} · استحقاق {formatDate(charge.dueDate)}</DialogDescription></DialogHeader>
      <div className="space-y-3 overflow-y-auto min-h-0">
        <div className="rounded-md border p-3 text-sm space-y-1"><div>المبلغ الحالي: <strong>{money(before)}</strong></div><div>المخصص للسداد: {money(paid)}</div><div>المتبقي: {money(before-paid)}</div></div>
        <div className="flex gap-2"><Button disabled={disabled} variant={kind==="discount"?"default":"outline"} onClick={()=>setKind("discount")}>خصم مالي</Button><Button disabled={disabled} variant={kind==="addition"?"default":"outline"} onClick={()=>setKind("addition")}>إضافة مالية</Button></div>
        <div className="grid grid-cols-2 gap-2"><div><Label htmlFor="adjustment-amount">المبلغ بالشيكل</Label><Input id="adjustment-amount" inputMode="decimal" dir="ltr" value={amount} disabled={disabled} onChange={e=>setAmount(e.target.value)}/></div><div><Label htmlFor="adjustment-date">تاريخ التعديل</Label><Input id="adjustment-date" type="date" dir="ltr" value={date} max={new Date().toISOString().slice(0,10)} disabled={disabled} onChange={e=>setDate(e.target.value)}/></div></div>
        <div><Label htmlFor="adjustment-reason">سبب التعديل *</Label><Input id="adjustment-reason" value={reason} maxLength={1000} disabled={disabled} onChange={e=>setReason(e.target.value)}/></div>
        {valid&&<div className="border rounded-md p-3 text-sm space-y-1"><div>المبلغ بعد التعديل: <strong>{money(after)}</strong></div><div>المتبقي قبل إعادة توزيع الرصيد: {money(Math.max(0,after-paid))}</div>{surplus>0&&<p>رصيد محصّل يتحرر للتسوية: {money(surplus)}</p>}<p className="text-muted-foreground">لا حركة نقدية؛ سيعاد توزيع الرصيد المحصّل حسب السياسة الحالية.</p></div>}
        {review&&<p className="text-sm">تأكيد تسجيل التعديل بتاريخ {formatDate(date)} وبسبب «{reason.trim()}»؟</p>}
        {error&&<p role="alert" className="text-sm text-destructive">{error}{uncertain?" — نتيجة الحفظ غير مؤكدة؛ أغلق النموذج وتحقق من سجل التعديلات قبل محاولة أخرى.":""}</p>}
        {history.isError&&<p role="alert" className="text-destructive text-sm">تعذر تحميل سجل التعديلات.</p>}
        <ChargeAdjustmentHistory events={history.data}/>
      </div>
      <DialogFooter><Button variant="outline" disabled={pending} onClick={onClose}>إلغاء</Button>{review?<><Button variant="outline" disabled={pending} onClick={()=>setReview(false)}>تعديل</Button><Button disabled={pending||!valid} onClick={submit}>تأكيد التنفيذ</Button></>:<Button disabled={!valid||uncertain||pending} onClick={()=>setReview(true)}>مراجعة</Button>}</DialogFooter>
    </DialogContent>
  </Dialog>;
}
