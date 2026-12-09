import {useState,useRef} from "react";
import {useCreateTransfer,useListLedgerAccounts} from "@workspace/api-client-react";
import {useQueryClient} from "@tanstack/react-query";
import {PermissionButton,usePermissions} from "@/lib/permissions";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Label} from "@/components/ui/label";
import {SearchableSelect} from "@/components/ui/searchable-select";
import {SmartDateInput} from "@/components/ui/smart-date-input";
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogFooter} from "@/components/ui/dialog";
import {useToast} from "@/hooks/use-toast";
import {invalidateFinancial} from "@/lib/invalidate";
import {formatAmount} from "@/lib/format";
export function TransferForm({fromAccountId,toAccountId,onClose}:{fromAccountId?:number;toAccountId?:number;onClose:()=>void}){
 const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient();
 const {data:accounts=[],isError,isFetching}=useListLedgerAccounts(),create=useCreateTransfer();
 const [form,setForm]=useState(()=>({fromAccountId:fromAccountId!=null?String(fromAccountId):"",toAccountId:toAccountId!=null?String(toAccountId):"",amount:"",txnDate:new Date().toISOString().slice(0,10),reference:""}));
 const [review,setReview]=useState(false),[uncertain,setUncertain]=useState(false),lock=useRef(false);
   const accountOptions = (accounts as any[]).filter(a => a.kind === "cash" || a.kind === "bank").map((a) => ({
    value: String(a.id),
    label: `${a.name} (${a.kind === "cash" ? "صندوق" : "بنك"}) — ${formatAmount(Number(a.balanceILS))}`,
  }));


 const handleSave=async()=>{
  if(!canWrite||lock.current||uncertain||isError||isFetching)return;
  if(fromAccountId!=null&&form.fromAccountId!==String(fromAccountId)||toAccountId!=null&&form.toAccountId!==String(toAccountId))return;
  if(!accountOptions.some(a=>a.value===form.fromAccountId)||!accountOptions.some(a=>a.value===form.toAccountId)||form.fromAccountId===form.toAccountId||!(Number(form.amount)>0)||!form.txnDate){toast({title:"راجع الحسابين والمبلغ والتاريخ",variant:"destructive"});return;}
  if(!review){setReview(true);return;}
  lock.current=true;
  try{await create.mutateAsync({data:{fromAccountId:Number(form.fromAccountId),toAccountId:Number(form.toAccountId),amountILS:Number(form.amount),txnDate:form.txnDate,reference:form.reference||null} as any});await invalidateFinancial(qc);toast({title:"تم تسجيل التحويل"});onClose();}
  catch(e:any){if(![400,401,403,404,409,422,429].includes(Number(e?.status)))setUncertain(true);toast({title:"تعذر التحويل",description:e.message,variant:"destructive"});}
  finally{lock.current=false;setReview(false);}
 };
 return <Dialog open={canWrite} onOpenChange={v=>{if(!v&&!lock.current)onClose();}}>
        <DialogContent className="sm:max-w-[480px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>تحويل بين الحسابات</DialogTitle></DialogHeader>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1" inert={review||create.isPending||uncertain}>
            <div>
              <Label>من حساب</Label>
              <SearchableSelect id="transfer-from" disabled={fromAccountId!=null} className="mt-1" value={form.fromAccountId} onChange={(v) => setForm((f) => ({ ...f, fromAccountId: v }))} options={accountOptions} placeholder="اختر الحساب المصدر" />
            </div>
            <div>
              <Label>إلى حساب</Label>
              <SearchableSelect id="transfer-to" disabled={toAccountId!=null} className="mt-1" value={form.toAccountId} onChange={(v) => setForm((f) => ({ ...f, toAccountId: v }))} options={accountOptions} placeholder="اختر الحساب الوجهة" />
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <Label htmlFor="transfer-amount">المبلغ (شيكل)</Label>
                <Input id="transfer-amount" className="mt-1 ltr-nums" type="number" min="0" value={form.amount} onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="transfer-date">التاريخ</Label>
                <SmartDateInput id="transfer-date" className="mt-1" value={form.txnDate} onChange={(v) => setForm((f) => ({ ...f, txnDate: v }))} />
              </div>
            </div>
            <div>
              <Label htmlFor="transfer-reference">مرجع (اختياري)</Label>
              <Input id="transfer-reference" className="mt-1" value={form.reference} onChange={(e) => setForm((f) => ({ ...f, reference: e.target.value }))} />
            </div>
          </div>
          {review&&<div className="border rounded-md p-2 text-sm" data-testid="transfer-review">تحويل {formatAmount(Number(form.amount),"ILS")} من {accountOptions.find(a=>a.value===form.fromAccountId)?.label} إلى {accountOptions.find(a=>a.value===form.toAccountId)?.label}. لا يعتبر إيراداً أو مصروفاً.</div>}{uncertain&&<p role="alert" className="text-destructive text-xs">نتيجة التحويل غير مؤكدة؛ راجع سجل التحويلات.</p>}
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            {review&&!create.isPending&&<Button variant="outline" onClick={()=>setReview(false)}>رجوع للتعديل</Button>}<Button variant="outline" onClick={onClose} disabled={create.isPending}>إلغاء</Button>
            <PermissionButton onClick={handleSave} disabled={create.isPending||uncertain||isError||isFetching}>{create.isPending ? "جارٍ التنفيذ…" : review?"تأكيد التحويل":"مراجعة التحويل"}</PermissionButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>;
}
