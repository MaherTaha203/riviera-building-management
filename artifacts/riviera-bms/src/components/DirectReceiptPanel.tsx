import {useRef,useState} from "react";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {customFetch} from "@workspace/api-client-react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {usePermissions} from "@/lib/permissions";
import {useToast} from "@/hooks/use-toast";
import {invalidateFinancial} from "@/lib/invalidate";
import {dateToIso} from "@/lib/smartDate";
type Row={id:number;dueDate:string;amount:string;issued?:{id:number;amountILS:string;allocatedILS:string;status:string}|null};
const asCents=(s:string)=>/^\d+(\.\d{1,2})?$/.test(s)?Math.round(Number(s)*100):0;
export function DirectReceiptPanel({contractId,currency,activeRevision,rows}:{contractId:number;currency:string;activeRevision:number;rows:Row[]}){
 const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient(),lock=useRef(false);
 const [rowId,setRowId]=useState(""),[nominal,setNominal]=useState(""),[booked,setBooked]=useState(""),[day,setDay]=useState(dateToIso(new Date())),[method,setMethod]=useState<"cash"|"bank_transfer">("cash"),[bank,setBank]=useState(""),[reason,setReason]=useState(""),[key,setKey]=useState(""),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false);
 const banks=useQuery({queryKey:["/api/bank-accounts","direct-receipt"],queryFn:()=>customFetch<Array<{id:number;bankName:string;accountName:string}>>("/api/bank-accounts"),enabled:canWrite&&method==="bank_transfer"});
 const choices=rows.filter(r=>r.issued?.status==="open"&&r.dueDate<=dateToIso(new Date()));
 const row=choices.find(r=>String(r.id)===rowId),n=asCents(nominal),b=currency==="ILS"?n:asCents(booked);
 const valid=!!row&&Number.isSafeInteger(n)&&Number.isSafeInteger(b)&&n>0&&n<=asCents(row.amount)&&b>0&&b<=99_999_999_999_999&&day>=row.dueDate&&day<=dateToIso(new Date())&&!!reason.trim()&&(method==="cash"||!banks.isFetching&&!banks.isError&&!!banks.data?.some(x=>String(x.id)===bank));
 const disabled=!!key||busy;
 async function submit(){
  if(!canWrite||!valid||!row||lock.current)return;
  if(!key){setKey(crypto.randomUUID());return;}
  lock.current=true;setBusy(true);
  try{
   const result=await customFetch<{receiptVoucherId:number}>("/api/contracts/"+contractId+"/payment-plans/collect-direct",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({installmentId:row.id,expectedActiveRevision:activeRevision,date:day,currency,nominalCents:n,bookedCents:b,method,bankAccountId:method==="cash"?null:Number(bank),requestKey:key,reason:reason.trim()})});
   toast({title:"تم تسجيل سند القبض #"+result.receiptVoucherId});setKey("");setNominal("");setBooked("");setReason("");setUncertain(false);await invalidateFinancial(qc);
  }catch(e){const status=Number((e as {status?:number})?.status);setUncertain(![400,401,403,404,409,422].includes(status));toast({title:"تعذر تأكيد التسجيل",description:e instanceof Error?e.message:"راجع السند",variant:"destructive"});}
  finally{lock.current=false;setBusy(false);}
 }
 if(!canWrite||!choices.length)return null;
 return <details className="rounded-md border p-3 space-y-2 text-sm" data-testid="direct-receipt-panel"><summary className="cursor-pointer font-medium">تسجيل دفعة مباشرة (نقد أو حوالة)</summary>
 <p className="text-xs text-muted-foreground">يُنشأ سند قبض للدفعة المحددة. الشيكات المحجوزة لا تُستهلك؛ المبلغ الزائد يحتاج مراجعة منفصلة.</p>
 <label className="block text-xs">الدفعة<select aria-label="الدفعة للتحصيل المباشر" className="w-full rounded border bg-background p-2" value={rowId} disabled={disabled} onChange={e=>setRowId(e.target.value)}><option value="">اختر استحقاقاً مفتوحاً</option>{choices.map(r=><option key={r.id} value={r.id}>{r.dueDate} — {r.amount} {currency} — #{r.id}</option>)}</select></label>
 {row&&<p className="text-xs">الاستحقاق: {row.issued?.amountILS} ₪ · المسدد: {row.issued?.allocatedILS} ₪</p>}
 <div className="grid sm:grid-cols-2 gap-2">
 <label className="text-xs">المبلغ بعملة العقد ({currency})<Input aria-label="المبلغ المباشر بعملة العقد" inputMode="decimal" value={nominal} disabled={disabled} onChange={e=>setNominal(e.target.value)}/></label>
 {currency!=="ILS"&&<label className="text-xs">المبلغ الفعلي بالشيكل<Input aria-label="المبلغ المباشر بالشيكل" inputMode="decimal" value={booked} disabled={disabled} onChange={e=>setBooked(e.target.value)}/></label>}
 <label className="text-xs">تاريخ القبض<Input aria-label="تاريخ القبض المباشر" type="date" value={day} disabled={disabled} onChange={e=>setDay(e.target.value)}/></label>
 <label className="text-xs">طريقة الدفع<select aria-label="طريقة الدفع المباشر" className="w-full rounded border bg-background p-2" value={method} disabled={disabled} onChange={e=>setMethod(e.target.value as "cash"|"bank_transfer")}><option value="cash">نقداً</option><option value="bank_transfer">حوالة بنكية</option></select></label>
 {method==="bank_transfer"&&<label className="text-xs">الحساب البنكي<select aria-label="الحساب للدفعة المباشرة" className="w-full rounded border bg-background p-2" value={bank} disabled={disabled} onChange={e=>setBank(e.target.value)}><option value="">اختر الحساب</option>{banks.data?.map(x=><option key={x.id} value={x.id}>{x.bankName} — {x.accountName}</option>)}</select></label>}
 </div>
 <label className="block text-xs">سبب التسجيل<Input aria-label="سبب القبض المباشر" value={reason} maxLength={1000} disabled={disabled} onChange={e=>setReason(e.target.value)}/></label>
 {key&&<p role="status" className="border rounded p-2 text-xs">مراجعة: {nominal} {currency} · {(b/100).toFixed(2)} ₪ · {day} · دفعة #{row?.id}. سيُحفظ سند واحد وتسوية الدفعة وفرق الصرف إن وجد.</p>}
 {uncertain&&<p role="alert" className="text-destructive text-xs">نتيجة الطلب غير مؤكدة. كرر التأكيد بنفس البيانات دون إنشاء سند آخر، أو راجع سجل السندات قبل إغلاق النموذج.</p>}
 <div className="flex gap-2"><Button size="sm" disabled={!valid||busy} onClick={()=>void submit()}>{key?"تأكيد القبض المباشر":"مراجعة القبض المباشر"}</Button>{key&&!uncertain&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>setKey("")}>رجوع</Button>}</div>
 </details>;
}

