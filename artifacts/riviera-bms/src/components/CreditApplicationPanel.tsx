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

export default function CreditApplicationPanel({contractId,currency,activeRevision,rows}:{contractId:number;currency:string;activeRevision:number;rows:Row[]}){
 const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient(),lock=useRef(false);
 const [releaseId,setReleaseId]=useState(""),[releaseReason,setReleaseReason]=useState(""),[releaseKey,setReleaseKey]=useState(""),[releaseBusy,setReleaseBusy]=useState(false);
 const [open,setOpen]=useState(false),[source,setSource]=useState(""),[target,setTarget]=useState(""),[amount,setAmount]=useState(""),[reason,setReason]=useState(""),[key,setKey]=useState(""),[busy,setBusy]=useState(false);
 const path="/api/contracts/"+contractId+"/payment-plans/";
 const review=useQuery({queryKey:[path+"credit-review"],queryFn:()=>customFetch<{candidates:Array<{receiptVoucherId:number;voucherNumber:string;date:string;availableCents:number|null;eligible:boolean;reason?:string}>;applications:Array<{id:number;receiptVoucherId:number;installmentId:number;amountCents:number;date:string}>;creditBalances:Record<number,number>}>(path+"credit-review"),enabled:open&&canWrite&&["ILS","USD","JOD"].includes(currency)});
 const candidates=(review.data?.candidates??[]).filter(c=>c.eligible&&c.availableCents!=null);
 const choices=rows.filter(r=>r.issued?.status==="open"&&r.dueDate<=dateToIso(new Date()));
 const v=candidates.find(c=>String(c.receiptVoucherId)===source),r=choices.find(c=>String(c.id)===target),n=asCents(amount);
 const valid=!!v&&!!r&&n>0&&Number.isSafeInteger(n)&&n<=v.availableCents!&&!!reason.trim()&&!review.isFetching&&!review.isError;
 async function submit(){
  if(!valid||!canWrite||!v||!r||lock.current)return;
  if(!key){setKey(crypto.randomUUID());return;}
  lock.current=true;setBusy(true);
  try{await customFetch(path+"apply-credit",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({receiptVoucherId:v.receiptVoucherId,installmentId:r.id,expectedActiveRevision:activeRevision,expectedAvailableCents:v.availableCents,amountCents:n,date:dateToIso(new Date()),requestKey:key,reason:reason.trim()})});toast({title:"تم تخصيص الرصيد دون قبض جديد"});setKey("");setAmount("");setReason("");await invalidateFinancial(qc);await review.refetch();}
  catch(e){toast({title:"تعذر تأكيد التخصيص",description:e instanceof Error?e.message:"راجع الرصيد قبل تكرار الطلب",variant:"destructive"});}
  finally{lock.current=false;setBusy(false);}
 }
 const applications=(review.data?.applications??[]).filter(a=>review.data?.creditBalances[a.receiptVoucherId]!=null);
 const application=applications.find(a=>String(a.id)===releaseId);
 const releaseValid=!!application&&!!releaseReason.trim()&&!review.isFetching&&!review.isError;
 async function release(){
  if(!canWrite||!releaseValid||!application||lock.current)return;
  if(!releaseKey){setReleaseKey(crypto.randomUUID());return;}
  lock.current=true;setReleaseBusy(true);
  try{
   await customFetch(path+"release-credit",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({receiptVoucherId:application.receiptVoucherId,applicationId:application.id,expectedActiveRevision:activeRevision,expectedAvailableCents:review.data!.creditBalances[application.receiptVoucherId],date:dateToIso(new Date()),requestKey:releaseKey,reason:releaseReason.trim()})});
   toast({title:"تم تحرير التخصيص دون رد المبلغ"});setReleaseId("");setReleaseReason("");setReleaseKey("");await invalidateFinancial(qc);await review.refetch();
  }catch(e){toast({title:"تعذر تأكيد تحرير الرصيد",description:e instanceof Error?e.message:"راجع السند قبل تكرار الطلب",variant:"destructive"});}
  finally{lock.current=false;setReleaseBusy(false);}
 }
 if(!canWrite||!["ILS","USD","JOD"].includes(currency))return null;
 return <details className="border rounded p-3 space-y-2 text-sm" onToggle={e=>setOpen(e.currentTarget.open)} data-testid="credit-application-panel"><summary className="cursor-pointer font-medium">تخصيص رصيد دائن قائم</summary>
 <p className="text-xs text-muted-foreground">اختر سنداً محصلاً ومثبتاً بعملة العقد. لا ينشئ هذا الإجراء سنداً أو حركة مالية جديدة.</p>
 {review.isError&&<p role="alert">تعذر فحص الرصيد <Button size="sm" variant="outline" onClick={()=>review.refetch()}>إعادة الفحص</Button></p>}
 <label className="block text-xs">سند الرصيد<select aria-label="سند الرصيد الدائن" className="w-full rounded border bg-background p-2" disabled={!!key||busy||review.isFetching} value={source} onChange={e=>setSource(e.target.value)}><option value="">اختر سنداً</option>{candidates.map(c=><option key={c.receiptVoucherId} value={c.receiptVoucherId}>{c.voucherNumber} — {(c.availableCents!/100).toFixed(2)} {currency}</option>)}</select></label>
 <label className="block text-xs">الدفعة<select aria-label="دفعة الرصيد الدائن" className="w-full rounded border bg-background p-2" disabled={!!key||busy} value={target} onChange={e=>setTarget(e.target.value)}><option value="">اختر دفعة</option>{choices.map(x=><option key={x.id} value={x.id}>{x.dueDate} — {x.amount} {currency}</option>)}</select></label>
 <label className="block text-xs">المبلغ بعملة العقد<Input aria-label="مبلغ الرصيد الدائن" inputMode="decimal" value={amount} disabled={!!key||busy} onChange={e=>setAmount(e.target.value)}/></label>
 <label className="block text-xs">سبب التخصيص<Input aria-label="سبب تخصيص الرصيد" value={reason} maxLength={1000} disabled={!!key||busy} onChange={e=>setReason(e.target.value)}/></label>
 {key&&<p role="status" className="text-xs">تخصيص {amount} {currency} من سند #{v?.receiptVoucherId} للدفعة #{r?.id} دون حركة مالية. إذا لم تتأكد النتيجة، راجع السند قبل إنشاء طلب آخر.</p>}
 <Button size="sm" disabled={!valid||busy||releaseBusy} onClick={()=>void submit()}>{key?"تأكيد تخصيص الرصيد":"مراجعة تخصيص الرصيد"}</Button>
 {applications.length>0&&<div className="border-t pt-3 space-y-2"><strong className="text-sm">تحرير تخصيص سابق</strong><p className="text-xs">يبقى القبض الأصلي محفوظاً ويعود المبلغ إلى الرصيد الدائن للعقد.</p><label className="block text-xs">التخصيص<select aria-label="التخصيص المراد تحريره" className="w-full rounded border bg-background p-2" value={releaseId} disabled={!!releaseKey||releaseBusy||busy} onChange={e=>setReleaseId(e.target.value)}><option value="">اختر تخصيصاً</option>{applications.map(a=><option key={a.id} value={a.id}>سند #{a.receiptVoucherId} — دفعة #{a.installmentId} — {(a.amountCents/100).toFixed(2)} {currency}</option>)}</select></label><label className="block text-xs">سبب التحرير<Input aria-label="سبب تحرير التخصيص" value={releaseReason} maxLength={1000} disabled={!!releaseKey||releaseBusy||busy} onChange={e=>setReleaseReason(e.target.value)}/></label>{releaseKey&&<p role="status" className="text-xs">مراجعة تحرير {(Number(application?.amountCents??0)/100).toFixed(2)} {currency} دون حركة قبض أو صرف جديدة؛ يسجل فرق العملة أو عكسه إن وجد.</p>}<Button size="sm" variant="outline" disabled={!releaseValid||releaseBusy||busy} onClick={()=>void release()}>{releaseKey?"تأكيد تحرير التخصيص":"مراجعة تحرير التخصيص"}</Button></div>}
 </details>;
}
