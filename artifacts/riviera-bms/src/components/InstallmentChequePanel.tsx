import {useRef,useState} from "react";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {customFetch} from "@workspace/api-client-react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {useToast} from "@/hooks/use-toast";
import {usePermissions} from "@/lib/permissions";
import {invalidateFinancial} from "@/lib/invalidate";

type Link={installmentId:number;activeInstallmentId?:number|null;planRevision:number;chequeId:number;chequeNumber:string;chequeStatus:string;chequeCurrency?:string;agreedContractAmount?:string|null;replacesChequeId?:number|null;receiptVoucherId:number|null};
type Installment={id:number;dueDate:string;amount:string};
type Candidate={id:number;chequeNumber:string;bankName:string;amount:number;currency:string;status:string;type:string;tenantId:number|null;receiptVoucherId:number|null;paymentInstallmentId?:number|null;dueDate:string};
const statusLabel:Record<string,string>={pending:"معلق",bounced:"مرتجع",cleared:"محصل",cancelled:"ملغى"};
export function InstallmentChequePanel({contractId,tenantId,currency,activeRevision,installments,links,reviewRequired}:{contractId:number;tenantId:number;currency:string;activeRevision:number;installments:Installment[];links:Link[];reviewRequired:boolean}){
 const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient(),lock=useRef(false);
 const [installment,setInstallment]=useState(""),[chequeId,setChequeId]=useState(""),[reason,setReason]=useState(""),[review,setReview]=useState(false),[busy,setBusy]=useState(false),[equivalent,setEquivalent]=useState(""),[replacement,setReplacement]=useState("");
 const candidates=useQuery({queryKey:["/api/cheques","rec-int-link-candidates"],queryFn:()=>customFetch<Candidate[]>("/api/cheques"),enabled:canWrite&&!reviewRequired,staleTime:0});
 const choices=(candidates.data??[]).filter(c=>c.tenantId===tenantId&&c.type==="incoming"&&c.receiptVoucherId!=null&&!c.paymentInstallmentId&&["pending","bounced"].includes(c.status)&&["ILS","USD","JOD"].includes(c.currency));
 const row=installments.find(i=>String(i.id)===installment),cheque=choices.find(c=>String(c.id)===chequeId);
 const predecessors=links.filter(l=>(l.activeInstallmentId??l.installmentId)===row?.id&&l.chequeStatus==="cancelled"&&!links.some(x=>x.replacesChequeId===l.chequeId));
 const mixed=!!cheque&&cheque.currency!==currency;
 const equivalentCents=/^\d+(\.\d{1,2})?$/.test(equivalent)?Math.round(Number(equivalent)*100):0;
 const valid=!!row&&!!cheque&&(!replacement||predecessors.some(l=>String(l.chequeId)===replacement))&&(!mixed||Number.isSafeInteger(equivalentCents)&&equivalentCents>0&&equivalentCents<=Math.round(Number(row.amount)*100))&&!!reason.trim()&&!candidates.isFetching&&!candidates.isError&&!reviewRequired;
 const submit=async()=>{
   if(!canWrite||!valid||!row||!cheque||lock.current)return;
   if(!review){setReview(true);return;}
   lock.current=true;setBusy(true);
   try{await customFetch("/api/contracts/"+contractId+"/payment-plans/link-cheque",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chequeId:cheque.id,receiptVoucherId:cheque.receiptVoucherId,installmentId:row.id,expectedActiveRevision:activeRevision,agreedContractCents:mixed?equivalentCents:null,replacesChequeId:replacement?Number(replacement):null,reason:reason.trim()})});
     toast({title:"تم ربط الشيك بالدفعة دون تسجيل تحصيل"});setReview(false);setChequeId("");setEquivalent("");setReplacement("");setReason("");await invalidateFinancial(qc);
   }catch(e){toast({title:"تعذر الربط",description:e instanceof Error?e.message:"راجع بيانات الشيك",variant:"destructive"});setReview(false);await candidates.refetch();}
   finally{lock.current=false;setBusy(false);}
 };
 return <section className="rounded-md border p-3 space-y-2 text-sm" data-testid="installment-cheque-panel">
   <strong>الشيكات الفعلية المرتبطة بالدفعات — إصدار {activeRevision}</strong>
   {links.length>0&&<div className="space-y-1">{links.map(l=><div key={l.chequeId} className="flex flex-wrap justify-between gap-2 border-b pb-1 text-xs"><span>الدفعة #{l.installmentId} · الشيك {l.chequeNumber}{l.agreedContractAmount&&<> · {l.agreedContractAmount} {currency}</>}</span><span>{statusLabel[l.chequeStatus]??l.chequeStatus} · سند #{l.receiptVoucherId??"—"}{l.replacesChequeId&&<> · بديل #{l.replacesChequeId}</>}</span></div>)}</div>}
   {reviewRequired&&<p role="alert" className="text-destructive text-xs">يوجد ارتباط غير متوافق مع الإصدار المعتمد؛ يلزم مراجعة محاسبية.</p>}
   {canWrite&&!reviewRequired&&<details className="space-y-2"><summary className="cursor-pointer font-medium">ربط شيك وسند موجودين</summary>
     <p className="text-xs text-muted-foreground">اختر الدفعة والشيك الفعلي صراحةً. الربط لا ينشئ سنداً جديداً ولا يسجل قبضاً.</p>
     <label className="block text-xs">الدفعة المعتمدة<select aria-label="الدفعة للربط" className="w-full rounded border bg-background p-2" value={installment} disabled={busy||review} onChange={e=>{setInstallment(e.target.value);setReplacement("");}}><option value="">اختر الدفعة</option>{installments.map(i=><option key={i.id} value={i.id}>{i.dueDate} — {i.amount} {currency} — #{i.id}</option>)}</select></label>
     <label className="block text-xs">الشيك الموجود<select aria-label="الشيك للربط" className="w-full rounded border bg-background p-2" value={chequeId} disabled={busy||review||candidates.isFetching} onChange={e=>{setChequeId(e.target.value);setEquivalent("");}}><option value="">اختر الشيك</option>{choices.map(c=><option key={c.id} value={c.id}>{c.chequeNumber} — {c.amount} {c.currency} — {c.bankName} — {c.dueDate} — #{c.id}</option>)}</select></label>
     {predecessors.length>0&&<label className="block text-xs">بديل عن شيك ملغى نهائياً (اختياري)<select aria-label="الشيك المستبدل" value={replacement} disabled={busy||review} onChange={e=>setReplacement(e.target.value)} className="w-full rounded border bg-background p-2"><option value="">ارتباط عادي</option>{predecessors.map(l=><option key={l.chequeId} value={l.chequeId}>{l.chequeNumber} — #{l.chequeId}</option>)}</select></label>}
     {mixed&&<label className="block text-xs">المعادل المتفق عليه بعملة العقد ({currency})<Input aria-label="معادل الشيك بعملة العقد" value={equivalent} inputMode="decimal" disabled={busy||review} onChange={e=>setEquivalent(e.target.value)}/></label>}
     {candidates.isError&&<p role="alert" className="text-destructive text-xs">تعذر تحميل الشيكات. <Button variant="outline" size="sm" onClick={()=>candidates.refetch()}>إعادة المحاولة</Button></p>}
     <label className="block text-xs">سبب الربط<Input aria-label="سبب الربط" value={reason} maxLength={1000} disabled={busy||review} onChange={e=>setReason(e.target.value)}/></label>
     {review&&row&&cheque&&<p role="status" className="rounded border p-2 text-xs">ربط الشيك {cheque.chequeNumber} وسند #{cheque.receiptVoucherId} بالدفعة #{row.id} بتاريخ {row.dueDate}. {mixed&&<>المعادل المعتمد {equivalent} {currency}. </>}{replacement&&<>بديل عن الشيك #{replacement}. </>}لن يتحرك أي رصيد.</p>}
     <div className="flex gap-2"><Button size="sm" disabled={!valid||busy} onClick={()=>void submit()}>{review?"تأكيد الربط":"مراجعة الربط"}</Button>{review&&<Button variant="outline" size="sm" disabled={busy} onClick={()=>setReview(false)}>رجوع</Button>}</div>
   </details>}
 </section>;
}
