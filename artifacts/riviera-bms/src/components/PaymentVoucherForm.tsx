import {payMethodLabels} from "@/components/FinancialProfile";
import { CreditCard as PageIcon } from "lucide-react";
import { ProfileLink } from "@/components/EntityProfile";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { useState, useRef } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SmartDateInput } from "@/components/ui/smart-date-input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { FilterBar } from "@/components/FilterBar";
import { invalidateFinancial } from "@/lib/invalidate";
import { useToast } from "@/hooks/use-toast";
import { useFormErrors } from "@/lib/useFormErrors";
import { FieldError } from "@/components/ui/field-error";
import { Plus, Pencil, Trash2, Printer } from "lucide-react";
import { usePrint, PrintButton, fmtMoney, fmtDate } from "@/lib/print";
import { PaymentVoucherDoc } from "@/lib/print/documents";
import { formatAmount, formatDate } from "@/lib/format";
import { useQueryClient } from "@tanstack/react-query";


import {useCreatePaymentVoucher,useUpdatePaymentVoucher,useGetExchangeRates,useListBankAccounts} from "@workspace/api-client-react";
const emptyForm = {
  date: new Date().toISOString().split("T")[0],
  beneficiaryName: "",
  amount: "",
  currency: "ILS",
  exchangeRate: "1",
  paymentMethod: "cash",
  category: "",
  bankAccountId: "",
  chequeNumber: "",
  bankName: "",
  chequeDate: "",
  dueDate: "",
  notes: "",
};


const categories = ["رواتب", "صيانة", "خدمات", "ضرائب", "تأمين", "كهرباء", "ماء", "نظافة", "أخرى"];

// Settle-on-clear redesign: a cheque payment's bank-balance effect posts only
// once its auto-created cheque actually clears — mirrored here as a badge.
export type PaymentContext={tenantId?:number;tenantName?:string;contractId?:number;amount?:number;paymentMethod?:"cash"|"bank_transfer";bankAccountId?:number};
export function PaymentVoucherForm({voucher,context,onClose}:{voucher?:any;context?:PaymentContext;onClose:()=>void}){
  const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient();
  const {errors,validate,clear}=useFormErrors();
  const [review,setReview]=useState(false);
  const {data:rates}=useGetExchangeRates(),{data:bankAccounts=[]}=useListBankAccounts();
  
  const create=useCreatePaymentVoucher(),update=useUpdatePaymentVoucher();
  const editing=voucher?.id??null,editingLocked=!!voucher&&voucher.chequeStatus!=null&&voucher.chequeStatus!=="pending";
  const [pending,setPending]=useState(false),[uncertain,setUncertain]=useState(false),lock=useRef(false);
  const [form,setForm]=useState(()=>voucher?({
      date: voucher.date,
      beneficiaryName: voucher.beneficiaryName,
      amount: String(voucher.amount),
      currency: voucher.currency,
      exchangeRate: String(voucher.exchangeRate),
      paymentMethod: voucher.paymentMethod,
      category: voucher.category,
      bankAccountId: voucher.bankAccountId ? String(voucher.bankAccountId) : "",
      chequeNumber: voucher.chequeNumber ?? "",
      bankName: voucher.bankName ?? "",
      chequeDate: voucher.chequeDate ?? "",
      dueDate: voucher.dueDate ?? "",
      notes: voucher.notes ?? "",
    }):({...emptyForm,date:new Date().toISOString().slice(0,10),amount:context?.amount!=null?String(context.amount):"",paymentMethod:context?.paymentMethod??"cash",bankAccountId:context?.bankAccountId!=null?String(context.bankAccountId):""}));
  const rateForCurrency = (cur: string) =>
    cur === "USD" ? Number(rates?.usdToILS ?? 3.7) :
    cur === "JOD" ? Number(rates?.jodToILS ?? 5.22) : 1;

  const amountILS = Number(form.amount) * Number(form.exchangeRate);


  const handleSave = async () => {
    if (!canWrite || lock.current || uncertain) return;
    if(context?.paymentMethod&&form.paymentMethod!==context.paymentMethod)return;
    if(context?.bankAccountId!=null&&form.bankAccountId!==String(context.bankAccountId))return;
    const isTransfer = form.paymentMethod === "bank_transfer";
    const isCheque = form.paymentMethod === "cheque";
    // A cheque payment needs the same four physical-cheque fields the server
    // requires to create its linked cheque row (lib/bank.ts's missingChequeFields).
    if (!validate({
      date: !form.date ? "التاريخ مطلوب" : "",
      beneficiaryName: !form.beneficiaryName.trim() ? "اسم المستفيد مطلوب" : "",
      amount: !(Number(form.amount) > 0) ? "أدخل مبلغاً أكبر من صفر" : "",
      category: !form.category.trim() ? "البند مطلوب" : "",
      bankAccountId: isTransfer && !form.bankAccountId ? "اختر الحساب البنكي" : "",
      chequeNumber: isCheque && !form.chequeNumber.trim() ? "رقم الشيك مطلوب" : "",
      bankName: isCheque && !form.bankName.trim() ? "بنك الساحب مطلوب" : "",
      chequeDate: isCheque && !form.chequeDate ? "تاريخ الشيك مطلوب" : "",
      dueDate: isCheque && !form.dueDate ? "تاريخ الاستحقاق مطلوب" : "",
    })) {
      toast({ title: "يرجى إكمال الحقول المطلوبة", variant: "destructive" });
      return;
    }
    // A bank_transfer payment draws money from a chosen account (by id); mirror
    // its name into bankName for display. Otherwise keep the free-text bankName.
    const selectedBank = (bankAccounts as any[]).find(b => String(b.id) === form.bankAccountId);
    const payload: Record<string, unknown> = {
      date: form.date,
      beneficiaryName: form.beneficiaryName,
      category: form.category,
      // A cheque's settlement account (ours, debited on clearing) is
      // collected here too — distinct from bankName below, the DRAWER's bank.
      bankAccountId: (isTransfer || isCheque) && form.bankAccountId ? Number(form.bankAccountId) : undefined,
      chequeNumber: isCheque ? (form.chequeNumber || undefined) : undefined,
      bankName: isCheque ? (form.bankName || undefined) : (isTransfer ? selectedBank?.bankName : undefined),
      chequeDate: isCheque ? (form.chequeDate || undefined) : undefined,
      dueDate: isCheque ? (form.dueDate || undefined) : undefined,
      notes: form.notes || undefined,
    };
    // Once the linked cheque has actually cleared/bounced, these fields are
    // locked server-side — omit them so re-saving unrelated fields (e.g.
    // notes) never trips that guard (the inputs are disabled too; see below).
    if (!editingLocked) {
      payload.paymentMethod = form.paymentMethod;
      payload.amount = Number(form.amount);
      payload.currency = form.currency;
      payload.exchangeRate = Number(form.exchangeRate);
      payload.amountILS = amountILS;
    }

    if(!review){setReview(true);return;}
    lock.current=true;setPending(true);
    try {
      if (editing) {
        await update.mutateAsync({ id: editing, data: payload as any });
        toast({ title: "تم التحديث" });
      } else {
        await create.mutateAsync({ data: payload as any });
        toast({ title: "تم إصدار سند الصرف" });
      }
      invalidateFinancial(qc);
      onClose();
    } catch (e: any) {
      if(![400,401,403,404,409,422,429].includes(Number(e?.status)))setUncertain(true);
      toast({ title: "خطأ", description: e.message, variant: "destructive" });
    }finally{lock.current=false;setPending(false);setReview(false);}
  };



return <Dialog open={canWrite} onOpenChange={v=>{if(!v&&!lock.current)onClose();}}>
        <DialogContent className="sm:max-w-[620px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7">
            <DialogTitle>{editing ? "تعديل سند الصرف" : "إصدار سند صرف جديد"}</DialogTitle>
          </DialogHeader>
          {editingLocked && (
            <p className="text-xs rounded-md bg-muted px-3 py-2 text-muted-foreground">
              الشيك المرتبط بهذا السند تم تحصيله أو ارتجاعه فعلاً — لا يمكن تعديل المبلغ أو العملة أو طريقة الدفع؛ صحّح ذلك بسند جديد. التاريخ والملاحظات وتفاصيل الشيك تبقى قابلة للتعديل.
            </p>
          )}
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1" inert={pending||uncertain||review}>
            <h3 className="text-xs font-semibold text-muted-foreground">بيانات السند</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <Label htmlFor="date">التاريخ *</Label>
                <SmartDateInput id="date" value={form.date} onChange={v => { setForm(f => ({ ...f, date: v })); clear("date"); }} className="mt-1" invalid={!!errors.date} />
                <FieldError msg={errors.date} />
              </div>
              <div>
                <Label htmlFor="paymentMethod">طريقة الدفع *</Label>
                <Select value={form.paymentMethod} onValueChange={v => setForm(f => ({ ...f, paymentMethod: v }))} disabled={editingLocked||!!context?.paymentMethod}>
                  <SelectTrigger id="paymentMethod" className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {Object.entries(payMethodLabels).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <Label htmlFor="beneficiaryName">المستفيد *</Label>
                <Input id="beneficiaryName" value={form.beneficiaryName} onChange={e => { setForm(f => ({ ...f, beneficiaryName: e.target.value })); clear("beneficiaryName"); }} aria-invalid={!!errors.beneficiaryName} className={`mt-1 ${errors.beneficiaryName ? "border-destructive" : ""}`} />
                <FieldError msg={errors.beneficiaryName} />
              </div>
              <div>
                <Label htmlFor="category">بند الصرف *</Label>
                <Select value={form.category} onValueChange={v => { setForm(f => ({ ...f, category: v })); clear("category"); }}>
                  <SelectTrigger id="category" aria-invalid={!!errors.category} className={`mt-1 ${errors.category ? "border-destructive" : ""}`}><SelectValue placeholder="اختر بنداً" /></SelectTrigger>
                  <SelectContent>
                    {categories.map(c => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                  </SelectContent>
                </Select>
                <FieldError msg={errors.category} />
              </div>
            </div>
            <h3 className="border-t pt-2 text-xs font-semibold text-muted-foreground">المبلغ والعملة</h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <Label htmlFor="currency">العملة *</Label>
                <Select value={form.currency} onValueChange={c => setForm(f => ({ ...f, currency: c, exchangeRate: String(rateForCurrency(c)) }))} disabled={editingLocked}>
                  <SelectTrigger id="currency" className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ILS">₪ ILS</SelectItem>
                    <SelectItem value="USD">$ USD</SelectItem>
                    <SelectItem value="JOD">JD JOD</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label htmlFor="amount">المبلغ *</Label>
                <Input id="amount" type="number" disabled={editingLocked} value={form.amount} onChange={e => { setForm(f => ({ ...f, amount: e.target.value })); clear("amount"); }} aria-invalid={!!errors.amount} className={`mt-1 ltr-nums ${errors.amount ? "border-destructive" : ""}`} />
                <FieldError msg={errors.amount} />
              </div>
              <div>
                <Label htmlFor="exchangeRate">سعر الصرف</Label>
                <Input id="exchangeRate" type="number" step="0.0001" disabled={editingLocked} value={form.exchangeRate} onChange={e => setForm(f => ({ ...f, exchangeRate: e.target.value }))} className="mt-1 ltr-nums" />
              </div>
            </div>
            {form.currency !== "ILS" && (
              <p className="text-sm text-muted-foreground ltr-nums">المبلغ بالشيقل: {formatAmount(amountILS, "ILS")}</p>
            )}
            {form.paymentMethod === "bank_transfer" && (
              <div>
                <Label htmlFor="bankAccountId">الحساب البنكي *</Label>
                <SearchableSelect
                  id="bankAccountId"
                  disabled={context?.bankAccountId!=null}
                  className="mt-1"
                  invalid={!!errors.bankAccountId}
                  value={form.bankAccountId}
                  onChange={v => { setForm(f => ({ ...f, bankAccountId: v })); clear("bankAccountId"); }}
                  options={(bankAccounts as any[]).map((b: any) => ({ value: String(b.id), label: `${b.bankName} — ${b.accountName}` }))}
                  placeholder="اختر الحساب الذي يُخصم منه المبلغ"
                />
                <FieldError msg={errors.bankAccountId} />
              </div>
            )}
            {form.paymentMethod === "cheque" && (
              <div className="grid gap-2.5 p-2.5 border rounded-[6px] bg-muted/20">
                <p className="text-sm font-medium">
                  بيانات الشيك — لن يُخصم من رصيد البنك إلا عند صرف الشيك فعلياً من صفحة الشيكات
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div><Label htmlFor="chequeNumber">رقم الشيك *</Label><Input id="chequeNumber" value={form.chequeNumber} onChange={e => { setForm(f => ({ ...f, chequeNumber: e.target.value })); clear("chequeNumber"); }} aria-invalid={!!errors.chequeNumber} className={`mt-1 ltr-nums ${errors.chequeNumber ? "border-destructive" : ""}`} /><FieldError msg={errors.chequeNumber} /></div>
                  <div><Label htmlFor="bankName">بنك الساحب *</Label><Input id="bankName" value={form.bankName} onChange={e => { setForm(f => ({ ...f, bankName: e.target.value })); clear("bankName"); }} aria-invalid={!!errors.bankName} className={`mt-1 ${errors.bankName ? "border-destructive" : ""}`} /><FieldError msg={errors.bankName} /></div>
                  <div><Label htmlFor="chequeDate">تاريخ الشيك *</Label><SmartDateInput id="chequeDate" value={form.chequeDate} onChange={v => { setForm(f => ({ ...f, chequeDate: v })); clear("chequeDate"); }} className="mt-1" invalid={!!errors.chequeDate} /><FieldError msg={errors.chequeDate} /></div>
                  <div><Label htmlFor="dueDate">تاريخ الاستحقاق *</Label><SmartDateInput id="dueDate" value={form.dueDate} onChange={v => { setForm(f => ({ ...f, dueDate: v })); clear("dueDate"); }} className="mt-1" invalid={!!errors.dueDate} /><FieldError msg={errors.dueDate} /></div>
                </div>
                <div>
                  <Label htmlFor="settlementAccountId">حساب التسوية (يُخصم عند الصرف)</Label>
                  <SearchableSelect id="settlementAccountId"
                    className="mt-1"
                    value={form.bankAccountId}
                    onChange={v => setForm(f => ({ ...f, bankAccountId: v }))}
                    options={(bankAccounts as any[]).map((b: any) => ({ value: String(b.id), label: `${b.bankName} — ${b.accountName}` }))}
                    placeholder="الحساب الذي يُخصم منه عند الصرف (يمكن تحديده لاحقاً من صفحة الشيكات)"
                  />
                </div>
              </div>
            )}
            <div><Label htmlFor="notes">ملاحظات</Label><Input id="notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="mt-1" /></div>
          </div>
          {uncertain&&<p role="alert" className="text-destructive text-xs">نتيجة الحفظ غير مؤكدة؛ تحقق من السندات قبل إعادة المحاولة.</p>}
          {review&&<div className="rounded-md border p-2 text-sm" data-testid="voucher-review"><strong>مراجعة السند</strong><p>{form.date} · {formatAmount(Number(form.amount),form.currency)} · {payMethodLabels[form.paymentMethod]} · {form.beneficiaryName}</p><p className="text-xs text-muted-foreground">{form.paymentMethod==="cheque"?"يُسجل الشيك المادي؛ لا يتحقق أثر السيولة حتى التحصيل أو الصرف الفعلي.":"ستنعكس العملية في الحسابات والتقارير بعد الحفظ."}</p></div>}
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <PermissionButton data-save-btn onClick={handleSave} disabled={pending||uncertain||create.isPending || update.isPending}>
              {create.isPending || update.isPending ? "جارٍ الحفظ…" : review?"تأكيد السند":editing ? "مراجعة التعديلات" : "مراجعة السند"}
            </PermissionButton>
            {review&&!pending&&<Button variant="outline" onClick={()=>setReview(false)}>رجوع للتعديل</Button>}<Button variant="outline" onClick={onClose} disabled={pending}>إلغاء</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>;
}
