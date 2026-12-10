import {useRef,useState} from "react";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {customFetch} from "@workspace/api-client-react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {usePermissions} from "@/lib/permissions";
import {useToast} from "@/hooks/use-toast";
import {invalidateFinancial} from "@/lib/invalidate";
import {dateToIso} from "@/lib/smartDate";

type EventType="requested"|"presented"|"cleared"|"bounced"|"returned"|"cancelled"|"retired";
type Event={id:number;attemptNumber:number;eventType:EventType;eventDate:string;originalDueDate:string;bankAccountId:number|null;reason:string;actualBookedILS?:string|null};
const labels:Record<EventType,string>={requested:"طلب إعادة التقديم",presented:"تقديم الشيك فعلياً",cleared:"نجاح التحصيل",bounced:"ارتجاع قبل التحصيل",returned:"ارتجاع بعد التحصيل",cancelled:"إلغاء طلب إعادة التقديم",retired:"إلغاء الشيك نهائياً للاستبدال"};
type Bank={id:number;bankName:string;accountName:string};
export function ChequeCollectionPanel({cheque,banks}:{cheque:{id:number;status:string;dueDate:string;bankAccountId?:number|null;amountILS:number};banks:Bank[]}){
 const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient(),lock=useRef(false);
 const path="/api/cheques/"+cheque.id+"/collection-events";
 const history=useQuery({queryKey:[path],queryFn:()=>customFetch<{linked:boolean;installmentId?:number;events:Event[];settlement?:{contractCurrency:string;settledContractAmount:string;bookedAppliedILS:string;settlementILS:string}|null}>(path),staleTime:0});
 const [action,setAction]=useState<EventType|"">(""),[day,setDay]=useState(dateToIso(new Date())),[reason,setReason]=useState(""),[bank,setBank]=useState(String(cheque.bankAccountId??"")),[review,setReview]=useState(false),[busy,setBusy]=useState(false);
 const [actual,setActual]=useState(cheque.amountILS.toFixed(2));
 const actualCents=/^\d+(\.\d{1,2})?$/.test(actual)?Math.round(Number(actual)*100):0;
 const events=history.data?.events??[],last=events.at(-1),today=dateToIso(new Date());
 let options:EventType[]=[];
 if(!last&&cheque.status==="pending")options=["presented","retired"];
 else if(last?.eventType==="requested"&&cheque.status==="bounced")options=["presented","cancelled"];
 else if(last?.eventType==="presented"&&cheque.status==="pending")options=["cleared","bounced"];
 else if(last?.eventType==="cleared"&&cheque.status==="cleared")options=["returned"];
 else if(cheque.status==="bounced"&&(!last||["bounced","returned","cancelled"].includes(last.eventType)))options=["requested","retired"];
 const attempt=action==="requested"?(last?.attemptNumber??0)+1:last?.attemptNumber??1;
 const bankId=action==="presented"?Number(bank):action==="requested"||action==="cancelled"||action==="retired"?null:last?.bankAccountId??null;
 const valid=!!action&&options.includes(action)&&!!day&&(action==="retired"||day>=cheque.dueDate)&&!!reason.trim()&&(action==="requested"?day>=today:day<=today)&&(action==="presented"||action==="cleared"||action==="bounced"||action==="returned"?!!bankId:true)&&(action!=="cleared"||Number.isSafeInteger(actualCents)&&actualCents>0&&actualCents<=99_999_999_999_999)&&!history.isFetching&&!history.isError;
 const submit=async()=>{
   if(!canWrite||!valid||lock.current||!action)return;
   if(!review){setReview(true);return;}
   lock.current=true;setBusy(true);
   try{
     await customFetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({attemptNumber:attempt,eventType:action,eventDate:day,reason:reason.trim(),bankAccountId:bankId,requestKey:attempt+"-"+action,actualBookedCents:action==="cleared"?actualCents:null})});
     await invalidateFinancial(qc);setAction("");setReason("");setReview(false);toast({title:"تم تسجيل الإجراء مع حفظ تاريخ الشيك"});
   }catch(e){toast({title:"تعذر تسجيل الإجراء",description:e instanceof Error?e.message:"راجع سجل المحاولات",variant:"destructive"});setReview(false);await history.refetch();}
   finally{lock.current=false;setBusy(false);}
 };
 return <section className="w-full rounded-md border p-3 space-y-2 text-sm" data-testid="cheque-collection-panel">
   <strong>سجل محاولات التحصيل</strong>
   <p className="text-xs text-muted-foreground">الاستحقاق الأصلي: {cheque.dueDate} · إعادة التقديم لا تغير تاريخ الاستحقاق أو رقم الشيك.</p>
   {history.isLoading&&<p>جارٍ تحميل المحاولات…</p>}{history.isError&&<p role="alert">تعذر تحميل السجل. <Button size="sm" variant="outline" onClick={()=>history.refetch()}>إعادة المحاولة</Button></p>}
   {events.map(e=><div key={e.id} className="border-b pb-1 text-xs"><strong>محاولة {e.attemptNumber} — {labels[e.eventType]}</strong><div>{e.eventDate} · {e.reason}{e.actualBookedILS!=null&&<> · {e.actualBookedILS} ₪</>}</div></div>)}
   {history.data?.settlement&&<p className="text-xs">تسوية الدفعة: {history.data.settlement.settlementILS} ₪ · التحصيل الفعلي: {history.data.settlement.bookedAppliedILS} ₪ · فرق الصرف: {(Number(history.data.settlement.bookedAppliedILS)-Number(history.data.settlement.settlementILS)).toFixed(2)} ₪</p>}
   {canWrite&&history.data?.linked&&options.length>0&&<div className="space-y-2">
     <label className="block text-xs">الإجراء<select aria-label="إجراء التحصيل" className="w-full rounded border bg-background p-2" value={action} disabled={review||busy||history.isFetching} onChange={e=>setAction(e.target.value as EventType|"")}><option value="">اختر الإجراء</option>{options.map(o=><option key={o} value={o}>{labels[o]}</option>)}</select></label>
     {action&&<>
       <label className="block text-xs">{action==="requested"?"تاريخ إعادة التقديم المخطط":"التاريخ الفعلي"}<Input aria-label="تاريخ الإجراء" type="date" dir="ltr" value={day} disabled={review||busy} onChange={e=>setDay(e.target.value)}/></label>
       {action==="presented"&&<label className="block text-xs">حساب التسوية البنكي<select aria-label="حساب التسوية البنكي" className="w-full rounded border bg-background p-2" value={bank} disabled={review||busy} onChange={e=>setBank(e.target.value)}><option value="">اختر الحساب</option>{banks.map(b=><option key={b.id} value={b.id}>{b.bankName} — {b.accountName}</option>)}</select></label>}
       {action==="cleared"&&<label className="block text-xs">المبلغ الفعلي المحصل بالشيكل<Input aria-label="المبلغ الفعلي المحصل بالشيكل" inputMode="decimal" dir="ltr" value={actual} disabled={review||busy} onChange={e=>setActual(e.target.value)}/></label>}
       <label className="block text-xs">السبب<Input aria-label="سبب الإجراء" value={reason} maxLength={1000} disabled={review||busy} onChange={e=>setReason(e.target.value)}/></label>
       {review&&<p role="status" className="rounded border p-2 text-xs">محاولة {attempt} · {labels[action]} · {day}. {action==="cleared"?"سيُسجّل التحصيل الفعلي "+actual+" ₪ وفرق الصرف وتسوية الدفعة.":action==="returned"?"سيُعكس التحصيل الأصلي وتُفتح الدفعة دون حذف التاريخ.":action==="retired"?"إلغاء نهائي وتحرير حجز الدفعة دون حركة مالية؛ لا يمكن إعادة تقديم هذا الشيك.":"لا حركة مالية."}</p>}
       <div className="flex gap-2"><Button size="sm" disabled={!valid||busy} onClick={()=>void submit()}>{review?"تأكيد الإجراء":"مراجعة الإجراء"}</Button>{review&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>setReview(false)}>رجوع</Button>}</div>
     </>}
   </div>}
 </section>;
}
