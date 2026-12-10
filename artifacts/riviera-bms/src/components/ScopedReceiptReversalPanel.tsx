import {useState,useRef} from "react";
import {useQueryClient} from "@tanstack/react-query";
import {customFetch} from "@workspace/api-client-react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {useToast} from "@/hooks/use-toast";
import {usePermissions} from "@/lib/permissions";
import {invalidateFinancial} from "@/lib/invalidate";
import {dateToIso} from "@/lib/smartDate";
export function ScopedReceiptReversalPanel({receipt}:{receipt:{id:number;date:string;contractSettlement:{bookedAppliedILS:string;settlementILS:string}}}){
 const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient(),lock=useRef(false);
 const [date,setDate]=useState(dateToIso(new Date())),[reason,setReason]=useState(""),[key,setKey]=useState(""),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false);
 const valid=date>=receipt.date&&date<=dateToIso(new Date())&&!!reason.trim();
 async function submit(){
  if(!canWrite||!valid||lock.current)return;
  if(!key){setKey(crypto.randomUUID());return;}
  lock.current=true;setBusy(true);
  try{await customFetch("/api/receipt-vouchers/"+receipt.id+"/reverse-scoped",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({date,reason:reason.trim(),requestKey:key,expectedBookedCents:Math.round(Number(receipt.contractSettlement.bookedAppliedILS)*100),expectedSettlementCents:Math.round(Number(receipt.contractSettlement.settlementILS)*100)})});toast({title:"تم عكس السند مع حفظ الأصل"});await invalidateFinancial(qc);}
  catch(e){const status=Number((e as {status?:number})?.status);setUncertain(![400,401,403,404,409,422].includes(status));toast({title:"تعذر تأكيد العكس",description:e instanceof Error?e.message:"راجع السند",variant:"destructive"});}
  finally{lock.current=false;setBusy(false);}
 }
 if(!canWrite)return null;
 return <details className="w-full border rounded p-2 space-y-2 text-xs" data-testid="scoped-reversal"><summary className="cursor-pointer font-medium">عكس سند القبض المخصص</summary>
 <p>استخدم هذا الإجراء فقط لإلغاء قبض موثق أو رد المبلغ فعلياً. لا يحذف السند الأصلي؛ يعكس {receipt.contractSettlement.bookedAppliedILS} ₪ ويعيد فتح {receipt.contractSettlement.settlementILS} ₪ من الاستحقاق.</p>
 <label className="block">تاريخ العكس<Input type="date" value={date} disabled={!!key||busy} onChange={e=>setDate(e.target.value)}/></label>
 <label className="block">سبب العكس<Input value={reason} maxLength={1000} disabled={!!key||busy} onChange={e=>setReason(e.target.value)}/></label>
 {uncertain&&<p role="alert">النتيجة غير مؤكدة. كرر الطلب نفسه أو راجع السند قبل إنشاء عملية أخرى.</p>}
 <div className="flex gap-2"><Button size="sm" variant="destructive" disabled={!valid||busy} onClick={()=>void submit()}>{key?"تأكيد عكس السند":"مراجعة العكس"}</Button>{key&&!uncertain&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>setKey("")}>رجوع</Button>}</div>
 </details>;
}
