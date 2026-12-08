import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { useMemo, useState } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { useOpenNewSignal } from "@/lib/shortcuts";
import { useListPaymentVouchers, useCreatePaymentVoucher, useUpdatePaymentVoucher, useDeletePaymentVoucher, useGetExchangeRates, useListBankAccounts } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SmartDateInput } from "@/components/ui/smart-date-input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { FilterBar } from "@/components/FilterBar";
import { usePersistedView } from "@/lib/usePersistedView";
import { invalidateFinancial } from "@/lib/invalidate";
import { useToast } from "@/hooks/use-toast";
import { useFormErrors } from "@/lib/useFormErrors";
import { FieldError } from "@/components/ui/field-error";
import { Plus, Pencil, Trash2, Printer } from "lucide-react";
import { usePrint, PrintButton, fmtMoney, fmtDate } from "@/lib/print";
import { PaymentVoucherDoc, ReportTable } from "@/lib/print/documents";
import { formatAmount, formatDate } from "@/lib/format";
import { useQueryClient } from "@tanstack/react-query";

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

const payMethodLabels: Record<string, string> = {
  cash: "نقداً",
  bank_transfer: "حوالة بنكية",
  cheque: "شيك",
  other: "أخرى",
};

const categories = ["رواتب", "صيانة", "خدمات", "ضرائب", "تأمين", "كهرباء", "ماء", "نظافة", "أخرى"];

// Settle-on-clear redesign: a cheque payment's bank-balance effect posts only
// once its auto-created cheque actually clears — mirrored here as a badge.
const chequeStatusLabels: Record<string, string> = { pending: "قيد الصرف", deposited: "قيد الصرف", cleared: "مصروف", bounced: "مرتجع", cancelled: "ملغى" };
const chequeStatusColors: Record<string, "default" | "secondary" | "destructive" | "outline"> = { pending: "secondary", deposited: "secondary", cleared: "default", bounced: "destructive", cancelled: "outline" };

export default function PaymentVouchers() {
  const { canWrite } = usePermissions();
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); setDeleteId(null); } }, [canWrite]);
  const { data: vouchers = [], isLoading, isError, isFetching } = useListPaymentVouchers();
  const { data: rates } = useGetExchangeRates();
  const { data: bankAccounts = [] } = useListBankAccounts();
  const create = useCreatePaymentVoucher();
  const update = useUpdatePaymentVoucher();
  const del = useDeletePaymentVoucher();
  const { toast } = useToast();
  const { errors, validate, clear, reset } = useFormErrors();
  const qc = useQueryClient();

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  // Locked once the linked cheque has actually cleared or bounced (settled) —
  // amount/currency/payment-method must then be corrected via a new voucher,
  // matching the server-side guard in paymentVouchers.ts's PATCH.
  const [editingLocked, setEditingLocked] = useState(false);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [form, setForm] = useState({ ...emptyForm });

  // Advanced combinable filters (V1.1 §8).
  const [view, setView, resetFilters] = usePersistedView("payments", "filters",
    { from: "", to: "", method: "all", currency: "all", category: "all" });
  const { from: fFrom, to: fTo, method: fMethod, currency: fCurrency, category: fCategory } = view;
  const filterCategories = useMemo(() => [...new Set((vouchers as any[]).map((v: any) => v.category).filter(Boolean))].sort(), [vouchers]);
  const filtered = useMemo(() => (vouchers as any[]).filter((v: any) => {
    if (fFrom && v.date < fFrom) return false;
    if (fTo && v.date > fTo) return false;
    if (fMethod !== "all" && v.paymentMethod !== fMethod) return false;
    if (fCurrency !== "all" && v.currency !== fCurrency) return false;
    if (fCategory !== "all" && v.category !== fCategory) return false;
    return true;
  }), [vouchers, fFrom, fTo, fMethod, fCurrency, fCategory]);

  const rateForCurrency = (cur: string) =>
    cur === "USD" ? Number(rates?.usdToILS ?? 3.7) :
    cur === "JOD" ? Number(rates?.jodToILS ?? 5.22) : 1;

  const amountILS = Number(form.amount) * Number(form.exchangeRate);

  const openNew = () => {
    setEditing(null);
    setEditingLocked(false);
    setForm({ ...emptyForm });
    reset();
    setOpen(true);
  };

  const openEdit = (v: any) => {
    setEditing(v.id);
    setEditingLocked(v.chequeStatus != null && v.chequeStatus !== "pending");
    setForm({
      date: v.date,
      beneficiaryName: v.beneficiaryName,
      amount: String(v.amount),
      currency: v.currency,
      exchangeRate: String(v.exchangeRate),
      paymentMethod: v.paymentMethod,
      category: v.category,
      bankAccountId: v.bankAccountId ? String(v.bankAccountId) : "",
      chequeNumber: v.chequeNumber ?? "",
      bankName: v.bankName ?? "",
      chequeDate: v.chequeDate ?? "",
      dueDate: v.dueDate ?? "",
      notes: v.notes ?? "",
    });
    reset();
    setOpen(true);
  };

  // F-key / header shortcut: open the "add new" dialog (V1.1 §2)
  useOpenNewSignal("/payment-vouchers", openNew);

  const handleSave = async () => {
    if (!canWrite) return;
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

    try {
      if (editing) {
        await update.mutateAsync({ id: editing, data: payload as any });
        toast({ title: "تم التحديث" });
      } else {
        await create.mutateAsync({ data: payload as any });
        toast({ title: "تم إصدار سند الصرف" });
      }
      invalidateFinancial(qc);
      setOpen(false);
    } catch (e: any) {
      toast({ title: "خطأ", description: e.message, variant: "destructive" });
    }
  };

  const handleDelete = async () => {
    if (!canWrite) return;
    if (!deleteId) return;
    try {
      await del.mutateAsync({ id: deleteId });
      invalidateFinancial(qc);
      toast({ title: "تم حذف السند" });
    } catch (e: any) {
      toast({ title: "خطأ", description: e.message, variant: "destructive" });
    } finally {
      setDeleteId(null);
    }
  };

  const print = usePrint();
  const printRegister = () => print(
    <ReportTable
      columns={[
        { label: "رقم السند", render: (v: any) => <span className="ltr-nums">{v.voucherNumber}</span> },
        { label: "التاريخ", render: (v: any) => <span className="ltr-nums">{fmtDate(v.date)}</span> },
        { label: "المستفيد", render: (v: any) => v.beneficiaryName },
        { label: "البند", render: (v: any) => v.category },
        { label: "المبلغ (شيكل)", render: (v: any) => <span className="ltr-nums">{fmtMoney(v.amountILS, "ILS")}</span> },
      ]}
      rows={filtered}
      footer={<tr><td colSpan={5}>الإجمالي</td><td className="ltr-nums">{fmtMoney(filtered.reduce((s, v) => s + Number(v.amountILS), 0), "ILS")}</td></tr>}
    />,
    { title: "سجل سندات الصرف" },
  );

  if (isLoading) return <div className="p-8 text-center animate-pulse text-muted-foreground">جاري التحميل...</div>;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight">سندات الصرف</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">تسجيل المصروفات والمدفوعات</p>
        </div>
        <div className="flex items-center gap-2">
          <PrintExportButton disabled={isLoading || isFetching || isError}
            prints={[{ label: "طباعة السجل", onClick: printRegister }]}
            exportSpec={{ filename: "payment-vouchers", headers: ["رقم السند","التاريخ","المستفيد","البند","المبلغ","العملة","المبلغ (شيكل)","طريقة الدفع"],
              getRows: () => [...filtered.map((v: any) => [v.voucherNumber, v.date, v.beneficiaryName, v.category, Number(v.amount), v.currency, Number(v.amountILS), v.paymentMethod]), ["الإجمالي (شيكل)", null, null, null, null, null, filtered.reduce((sum, v) => sum + Number(v.amountILS), 0), null]] }}
          />
          <PermissionButton onClick={openNew} className="flex items-center gap-2">
            <Plus size={16} />إصدار سند صرف
          </PermissionButton>
        </div>
      </div>

      <FilterBar
        from={fFrom} to={fTo} onFrom={v => setView({ from: v })} onTo={v => setView({ to: v })}
        selects={[
          { key: "method", label: "طريقة الدفع", value: fMethod, onChange: v => setView({ method: v }),
            options: [{ value: "all", label: "الكل" }, { value: "cash", label: "نقداً" }, { value: "bank_transfer", label: "حوالة بنكية" }, { value: "cheque", label: "شيك" }] },
          { key: "currency", label: "العملة", value: fCurrency, onChange: v => setView({ currency: v }),
            options: [{ value: "all", label: "الكل" }, { value: "ILS", label: "ILS" }, { value: "USD", label: "USD" }, { value: "JOD", label: "JOD" }] },
          { key: "category", label: "البند", value: fCategory, onChange: v => setView({ category: v }),
            options: [{ value: "all", label: "الكل" }, ...filterCategories.map((c) => ({ value: c, label: c }))] },
        ]}
        onReset={resetFilters}
        resultCount={filtered.length}
      />

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>رقم السند</TableHead>
                <TableHead>التاريخ</TableHead>
                <TableHead>المستفيد</TableHead>
                <TableHead>البند</TableHead>
                <TableHead>طريقة الدفع</TableHead>
                <TableHead>المبلغ</TableHead>
                <TableHead>ملاحظات</TableHead>
                <TableHead>إجراءات</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((v: any) => {
                const chequeLocked = v.chequeStatus != null && v.chequeStatus !== "pending";
                return (
                <TableRow key={v.id}>
                  <TableCell className="font-mono text-sm ltr-nums">{v.voucherNumber}</TableCell>
                  <TableCell className="ltr-nums">{formatDate(v.date)}</TableCell>
                  <TableCell>{v.beneficiaryName}</TableCell>
                  <TableCell><Badge variant="outline">{v.category}</Badge></TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      <span>{payMethodLabels[v.paymentMethod] ?? v.paymentMethod}</span>
                      {v.chequeStatus != null && (
                        <Badge variant={chequeStatusColors[v.chequeStatus] ?? "outline"}>{chequeStatusLabels[v.chequeStatus] ?? v.chequeStatus}</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="ltr-nums font-semibold text-rose-600">{formatAmount(v.amountILS, "ILS")}</TableCell>
                  <TableCell className="text-muted-foreground text-sm">{v.notes ?? "—"}</TableCell>
                  <TableCell>
                    <div className="flex gap-1">
                      <Button size="sm" variant="ghost" title="طباعة" onClick={() => print(<PaymentVoucherDoc v={v} />, { title: `سند صرف ${v.voucherNumber}`, refNumber: v.voucherNumber })}>
                        <Printer size={14} />
                      </Button>
                      <PermissionButton size="sm" variant="ghost" onClick={() => openEdit(v)}>
                        <Pencil size={14} />
                      </PermissionButton>
                      <PermissionButton
                        size="sm" variant="ghost" className="text-destructive"
                        title={chequeLocked ? "تعذّر الحذف: الشيك المرتبط تم تحصيله أو ارتجاعه فعلاً؛ تعامل معه من صفحة الشيكات" : "حذف"}
                        disabled={chequeLocked}
                        onClick={() => setDeleteId(v.id)}
                      >
                        <Trash2 size={14} />
                      </PermissionButton>
                    </div>
                  </TableCell>
                </TableRow>
                );
              })}
              {vouchers.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="text-center py-12">
                    <div className="flex flex-col items-center gap-3 text-muted-foreground">
                      <p className="text-sm">لا توجد سندات صرف حالياً</p>
                      <PermissionButton size="sm" variant="outline" onClick={openNew}>
                        <Plus size={14} className="ml-1" />إصدار سند صرف
                      </PermissionButton>
                    </div>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Form Dialog */}
      <Dialog open={canWrite && (open)} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[620px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7">
            <DialogTitle>{editing ? "تعديل سند الصرف" : "إصدار سند صرف جديد"}</DialogTitle>
          </DialogHeader>
          {editingLocked && (
            <p className="text-xs rounded-md bg-muted px-3 py-2 text-muted-foreground">
              الشيك المرتبط بهذا السند تم تحصيله أو ارتجاعه فعلاً — لا يمكن تعديل المبلغ أو العملة أو طريقة الدفع؛ صحّح ذلك بسند جديد. التاريخ والملاحظات وتفاصيل الشيك تبقى قابلة للتعديل.
            </p>
          )}
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <h3 className="text-xs font-semibold text-muted-foreground">بيانات السند</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <Label htmlFor="date">التاريخ *</Label>
                <SmartDateInput id="date" value={form.date} onChange={v => { setForm(f => ({ ...f, date: v })); clear("date"); }} className="mt-1" invalid={!!errors.date} />
                <FieldError msg={errors.date} />
              </div>
              <div>
                <Label htmlFor="paymentMethod">طريقة الدفع *</Label>
                <Select value={form.paymentMethod} onValueChange={v => setForm(f => ({ ...f, paymentMethod: v }))} disabled={editingLocked}>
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
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <PermissionButton data-save-btn onClick={handleSave} disabled={create.isPending || update.isPending}>
              {create.isPending || update.isPending ? "جارٍ الحفظ…" : editing ? "حفظ التعديلات" : "إصدار السند"}
            </PermissionButton>
            <Button variant="outline" onClick={() => setOpen(false)}>إلغاء</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirm */}
      <AlertDialog open={canWrite && (deleteId !== null)} onOpenChange={o => { if (!o) setDeleteId(null); }}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle>تأكيد الحذف</AlertDialogTitle>
            <AlertDialogDescription>سيُعكس الأثر المحاسبي للسند. السند المرتبط بشيك محصل أو مرتجع أو فترة محمية يخضع لقيود الخادم.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-row-reverse gap-2">
            <AlertDialogAction onClick={handleDelete} className="bg-destructive ">حذف</AlertDialogAction>
            <AlertDialogCancel>إلغاء</AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
