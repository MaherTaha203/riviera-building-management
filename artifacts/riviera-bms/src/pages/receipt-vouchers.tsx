import { TenantContextBanner } from "@/components/TenantContextBanner";
import { useTenantContext } from "@/lib/tenant-context";
import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { useMemo, useState } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { useOpenNewSignal } from "@/lib/shortcuts";
import { useListReceiptVouchers, useCreateReceiptVoucher, useUpdateReceiptVoucher, useDeleteReceiptVoucher, useListTenants, useListContracts, useGetExchangeRates, useListBankAccounts } from "@workspace/api-client-react";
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
import { Plus, Pencil, Trash2, Receipt, Printer } from "lucide-react";
import { formatAmount, formatDate } from "@/lib/format";
import { useQueryClient } from "@tanstack/react-query";
import { usePrint, PrintButton, fmtMoney, fmtDate } from "@/lib/print";
import { ReceiptVoucherDoc, ReportTable } from "@/lib/print/documents";

const emptyForm = {
  date: new Date().toISOString().split("T")[0],
  payerName: "",
  tenantId: "",
  contractId: "",
  amount: "",
  currency: "ILS",
  exchangeRate: "1",
  paymentMethod: "cash",
  bankAccountId: "",
  chequeNumber: "",
  bankName: "",
  chequeDate: "",
  dueDate: "",
  accountHolderName: "",
  notes: "",
};

const payMethodLabels: Record<string, string> = {
  cash: "نقداً",
  bank_transfer: "حوالة بنكية",
  cheque: "شيك",
  other: "أخرى",
};

// Settle-on-clear redesign: a cheque receipt's tenant/rent-charge effect
// posts only once its auto-created cheque actually clears — these badges
// mirror that status next to the voucher ("قيد التحصيل" while pending).
const chequeStatusLabels: Record<string, string> = { pending: "قيد التحصيل", deposited: "قيد التحصيل", cleared: "محصّل", bounced: "مرتجع", cancelled: "ملغى" };
const chequeStatusColors: Record<string, "default" | "secondary" | "destructive" | "outline"> = { pending: "secondary", deposited: "secondary", cleared: "default", bounced: "destructive", cancelled: "outline" };

export default function ReceiptVouchers() {
  const contextId=useTenantContext();
  usePermissionEffect(()=>{setOpen(false);setDeleteId(null);},[contextId]);
  const { canWrite } = usePermissions();
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); setDeleteId(null); } }, [canWrite]);
  const { data: vouchers = [], isLoading, isError, isFetching } = useListReceiptVouchers();
  const { data: tenants = [] } = useListTenants();
  const { data: contracts = [] } = useListContracts();
  const { data: rates } = useGetExchangeRates();
  const { data: bankAccounts = [] } = useListBankAccounts();
  const create = useCreateReceiptVoucher();
  const update = useUpdateReceiptVoucher();
  const del = useDeleteReceiptVoucher();
  const { toast } = useToast();
  const { errors, validate, clear, reset } = useFormErrors();
  const qc = useQueryClient();

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  // Locked once the linked cheque has actually cleared or bounced (settled) —
  // amount/currency/tenant/payment-method must then be corrected via a new
  // voucher, matching the server-side guard in receiptVouchers.ts's PATCH.
  const [editingLocked, setEditingLocked] = useState(false);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [form, setForm] = useState({ ...emptyForm });

  // Advanced combinable filters (V1.1 §8) — client-side over the loaded list.
  const [view, setView, resetFilters] = usePersistedView("receipts", "filters",
    { from: "", to: "", method: "all", currency: "all", tenant: "all" });
  const { from: fFrom, to: fTo, method: fMethod, currency: fCurrency, tenant: fTenant } = view;
  const filtered = useMemo(() => (vouchers as any[]).filter((v: any) => {
    if(contextId!==null)return v.tenantId===contextId;
    if (fFrom && v.date < fFrom) return false;
    if (fTo && v.date > fTo) return false;
    if (fMethod !== "all" && v.paymentMethod !== fMethod) return false;
    if (fCurrency !== "all" && v.currency !== fCurrency) return false;
    if (fTenant !== "all" && String(v.tenantId) !== fTenant) return false;
    return true;
  }), [vouchers, fFrom, fTo, fMethod, fCurrency, fTenant, contextId]);

  const rateForCurrency = (cur: string) =>
    cur === "USD" ? Number(rates?.usdToILS ?? 3.7) :
    cur === "JOD" ? Number(rates?.jodToILS ?? 5.22) : 1;

  const amountILS = Number(form.amount) * Number(form.exchangeRate);
  const onCurrencyChange = (c: string) => setForm(f => ({ ...f, currency: c, exchangeRate: String(rateForCurrency(c)) }));

  const openNew = () => {
    setEditing(null);
    setEditingLocked(false);
    const tenant=tenants.find(t=>t.id===contextId);
    setForm({ ...emptyForm, tenantId:contextId===null?"":String(contextId), payerName:tenant?.name??"" });
    reset();
    setOpen(true);
  };

  const openEdit = (v: any) => {
    setEditing(v.id);
    setEditingLocked(v.chequeStatus != null && v.chequeStatus !== "pending");
    setForm({
      date: v.date,
      payerName: v.payerName,
      tenantId: v.tenantId ? String(v.tenantId) : "",
      contractId: v.contractId ? String(v.contractId) : "",
      amount: String(v.amount),
      currency: v.currency,
      exchangeRate: String(v.exchangeRate),
      paymentMethod: v.paymentMethod,
      bankAccountId: v.bankAccountId ? String(v.bankAccountId) : "",
      chequeNumber: v.chequeNumber ?? "",
      bankName: v.bankName ?? "",
      chequeDate: v.chequeDate ?? "",
      dueDate: v.dueDate ?? "",
      accountHolderName: v.accountHolderName ?? "",
      notes: v.notes ?? "",
    });
    reset();
    setOpen(true);
  };

  // F-key / header shortcut: open the "add new" dialog (V1.1 §2)
  useOpenNewSignal("/receipt-vouchers", openNew);

  const handleSave = async () => {
    if (!canWrite) return;
    if(contextId!==null&&(form.tenantId!==String(contextId))){toast({title:"تغير سياق المستأجر؛ أعد فتح النموذج",variant:"destructive"});return;}
    const isTransfer = form.paymentMethod === "bank_transfer";
    const isCheque = form.paymentMethod === "cheque";
    // Inline required-field validation before we hit the API. A cheque
    // receipt needs the same four physical-cheque fields the server requires
    // to create its linked cheque row (lib/bank.ts's missingChequeFields).
    if (!validate({
      date: !form.date ? "التاريخ مطلوب" : "",
      payerName: !form.payerName.trim() ? "اسم الدافع مطلوب" : "",
      amount: !(Number(form.amount) > 0) ? "أدخل مبلغاً أكبر من صفر" : "",
      bankAccountId: isTransfer && !form.bankAccountId ? "اختر الحساب البنكي" : "",
      chequeNumber: isCheque && !form.chequeNumber.trim() ? "رقم الشيك مطلوب" : "",
      bankName: isCheque && !form.bankName.trim() ? "بنك الساحب مطلوب" : "",
      chequeDate: isCheque && !form.chequeDate ? "تاريخ الشيك مطلوب" : "",
      dueDate: isCheque && !form.dueDate ? "تاريخ الاستحقاق مطلوب" : "",
    })) {
      toast({ title: "يرجى إكمال الحقول المطلوبة", variant: "destructive" });
      return;
    }
    // For a bank transfer the money moves into a chosen account (by id); mirror
    // its name into bankName for display. Otherwise keep the free-text bankName.
    const selectedBank = (bankAccounts as any[]).find(b => String(b.id) === form.bankAccountId);
    const payload: Record<string, unknown> = {
      date: form.date,
      payerName: form.payerName,
      contractId: form.contractId ? Number(form.contractId) : undefined,
      // A cheque's settlement account (ours, deposited into on clearing) is
      // collected here too — distinct from bankName below, the DRAWER's bank.
      bankAccountId: (isTransfer || isCheque) && form.bankAccountId ? Number(form.bankAccountId) : undefined,
      chequeNumber: isCheque ? (form.chequeNumber || undefined) : undefined,
      bankName: isCheque ? (form.bankName || undefined) : (isTransfer ? selectedBank?.bankName : undefined),
      chequeDate: isCheque ? (form.chequeDate || undefined) : undefined,
      dueDate: isCheque ? (form.dueDate || undefined) : undefined,
      accountHolderName: isCheque ? (form.accountHolderName || undefined) : undefined,
      notes: form.notes || undefined,
    };
    // Once the linked cheque has actually cleared/bounced, these fields are
    // locked server-side (freeze: a settled effect is never mutated in
    // place) — omit them entirely so re-saving unrelated fields (e.g. notes)
    // never trips that guard (the inputs themselves are disabled too; see below).
    if (!editingLocked) {
      payload.paymentMethod = form.paymentMethod;
      payload.tenantId = form.tenantId ? Number(form.tenantId) : undefined;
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
        toast({ title: "تم إصدار السند" });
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

  const tenantContracts = form.tenantId
    ? (contracts as any[]).filter((c: any) => String(c.tenantId) === form.tenantId)
    : [];

  const print = usePrint();
  const printRegister = () => print(
    <ReportTable
      columns={[
        { label: "رقم السند", render: (v: any) => <span className="ltr-nums">{v.voucherNumber}</span> },
        { label: "التاريخ", render: (v: any) => <span className="ltr-nums">{fmtDate(v.date)}</span> },
        { label: "الدافع", render: (v: any) => v.payerName },
        { label: "المبلغ (شيكل)", render: (v: any) => <span className="ltr-nums">{fmtMoney(v.amountILS, "ILS")}</span> },
      ]}
      rows={filtered}
      footer={<tr><td colSpan={4}>الإجمالي</td><td className="ltr-nums">{fmtMoney(filtered.reduce((s, v) => s + Number(v.amountILS), 0), "ILS")}</td></tr>}
    />,
    { title: "سجل سندات القبض" },
  );

  if (isLoading) return <div className="p-8 text-center animate-pulse text-muted-foreground">جاري التحميل...</div>;

  return (
    <div className="space-y-6">
      {contextId!==null&&<TenantContextBanner tenantId={contextId} path="/receipt-vouchers"/>}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight">سندات القبض</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">تسجيل المبالغ المقبوضة</p>
        </div>
        <div className="flex items-center gap-2">
          <PrintExportButton disabled={isLoading || isFetching || isError}
            prints={[{ label: "طباعة السجل", onClick: printRegister }]}
            exportSpec={{ filename: "receipt-vouchers", headers: ["رقم السند","التاريخ","المستلم من","المستأجر","المبلغ","العملة","المبلغ (شيكل)","طريقة الدفع"],
              getRows: () => [...filtered.map((v: any) => [v.voucherNumber, v.date, v.payerName, v.tenantName ?? "", Number(v.amount), v.currency, Number(v.amountILS), v.paymentMethod]), ["الإجمالي (شيكل)", null, null, null, null, null, filtered.reduce((sum, v) => sum + Number(v.amountILS), 0), null]] }}
          />
          <PermissionButton onClick={openNew} className="flex items-center gap-2">
            <Plus size={16} />إصدار سند قبض
          </PermissionButton>
        </div>
      </div>

      {contextId===null&&<FilterBar
        from={fFrom} to={fTo} onFrom={v => setView({ from: v })} onTo={v => setView({ to: v })}
        selects={[
          { key: "method", label: "طريقة الدفع", value: fMethod, onChange: v => setView({ method: v }),
            options: [{ value: "all", label: "الكل" }, { value: "cash", label: "نقداً" }, { value: "bank_transfer", label: "حوالة بنكية" }, { value: "cheque", label: "شيك" }] },
          { key: "currency", label: "العملة", value: fCurrency, onChange: v => setView({ currency: v }),
            options: [{ value: "all", label: "الكل" }, { value: "ILS", label: "ILS" }, { value: "USD", label: "USD" }, { value: "JOD", label: "JOD" }] },
          { key: "tenant", label: "المستأجر", value: fTenant, onChange: v => setView({ tenant: v }),
            options: [{ value: "all", label: "الكل" }, ...(tenants as any[]).map((t: any) => ({ value: String(t.id), label: t.name }))] },
        ]}
        onReset={resetFilters}
        resultCount={filtered.length}
      />}

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>رقم السند</TableHead>
                <TableHead>التاريخ</TableHead>
                <TableHead>الدافع</TableHead>
                <TableHead>طريقة الدفع</TableHead>
                <TableHead>المبلغ</TableHead>
                <TableHead>ملاحظات</TableHead>
                <TableHead>إجراءات</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((v: any) => {
                // A cheque-method receipt settles (credits the tenant) only once
                // its auto-created cheque clears; while pending/bounced the
                // underlying receivable stays open — surfaced here as a badge.
                const chequeLocked = v.chequeStatus != null && v.chequeStatus !== "pending";
                return (
                <TableRow key={v.id}>
                  <TableCell className="font-mono text-sm ltr-nums">{v.voucherNumber}</TableCell>
                  <TableCell className="ltr-nums">{formatDate(v.date)}</TableCell>
                  <TableCell>{v.payerName}{v.tenantName ? ` (${v.tenantName})` : ""}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      <Badge variant="outline">{payMethodLabels[v.paymentMethod] ?? v.paymentMethod}</Badge>
                      {v.chequeStatus != null && (
                        <Badge variant={chequeStatusColors[v.chequeStatus] ?? "outline"}>{chequeStatusLabels[v.chequeStatus] ?? v.chequeStatus}</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="ltr-nums font-semibold text-emerald-600">{formatAmount(v.amountILS, "ILS")}</TableCell>
                  <TableCell className="text-muted-foreground text-sm">{v.notes ?? "—"}</TableCell>
                  <TableCell>
                    <div className="flex gap-1">
                      <Button size="sm" variant="ghost" title="طباعة" onClick={() => print(<ReceiptVoucherDoc v={v} />, { title: `سند قبض ${v.voucherNumber}`, refNumber: v.voucherNumber })}>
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
                  <TableCell colSpan={7} className="text-center py-12">
                    <div className="flex flex-col items-center gap-3 text-muted-foreground">
                      <p className="text-sm">لا توجد سندات قبض حالياً</p>
                      <PermissionButton size="sm" variant="outline" onClick={openNew}>
                        <Plus size={14} className="ml-1" />إصدار سند قبض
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
            <DialogTitle>
              <Receipt className="inline ml-2" size={18} />
              {editing ? "تعديل سند القبض" : "إصدار سند قبض جديد"}
            </DialogTitle>
          </DialogHeader>
          {editingLocked && (
            <p className="text-xs rounded-md bg-muted px-3 py-2 text-muted-foreground">
              الشيك المرتبط بهذا السند تم تحصيله أو ارتجاعه فعلاً — لا يمكن تعديل المبلغ أو العملة أو طريقة الدفع أو المستأجر؛ صحّح ذلك بسند جديد. التاريخ والملاحظات وتفاصيل الشيك تبقى قابلة للتعديل.
            </p>
          )}
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <h3 className="text-xs font-semibold text-muted-foreground">بيانات السند</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div><Label htmlFor="date">التاريخ *</Label><SmartDateInput id="date" value={form.date} onChange={v => { setForm(f => ({ ...f, date: v })); clear("date"); }} className="mt-1" invalid={!!errors.date} /><FieldError msg={errors.date} /></div>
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
            <div><Label htmlFor="payerName">اسم الدافع *</Label><Input id="payerName" value={form.payerName} onChange={e => { setForm(f => ({ ...f, payerName: e.target.value })); clear("payerName"); }} aria-invalid={!!errors.payerName} className={`mt-1 ${errors.payerName ? "border-destructive" : ""}`} /><FieldError msg={errors.payerName} /></div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <Label htmlFor="tenantId">المستأجر</Label>
                <SearchableSelect id="tenantId"
                  className="mt-1"
                  disabled={editingLocked||contextId!==null}
                  value={form.tenantId}
                  onChange={v => setForm(f => ({ ...f, tenantId: v, contractId: "" }))}
                  options={(tenants as any[]).map((t: any) => ({ value: String(t.id), label: t.name }))}
                  placeholder="اختر مستأجراً"
                />
              </div>
              <div>
                <Label htmlFor="contractId">العقد</Label>
                <SearchableSelect id="contractId"
                  className="mt-1"
                  value={form.contractId}
                  onChange={v => setForm(f => ({ ...f, contractId: v }))}
                  options={tenantContracts.map((c: any) => ({ value: String(c.id), label: c.contractNumber }))}
                  placeholder="اختر عقداً"
                  disabled={!form.tenantId}
                />
              </div>
            </div>
            <h3 className="border-t pt-2 text-xs font-semibold text-muted-foreground">المبلغ والعملة</h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <Label htmlFor="currency">العملة *</Label>
                <Select value={form.currency} onValueChange={onCurrencyChange} disabled={editingLocked}>
                  <SelectTrigger id="currency" className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ILS">₪ ILS</SelectItem>
                    <SelectItem value="USD">$ USD</SelectItem>
                    <SelectItem value="JOD">JD JOD</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div><Label htmlFor="amount">المبلغ *</Label><Input id="amount" type="number" disabled={editingLocked} value={form.amount} onChange={e => { setForm(f => ({ ...f, amount: e.target.value })); clear("amount"); }} aria-invalid={!!errors.amount} className={`mt-1 ltr-nums ${errors.amount ? "border-destructive" : ""}`} /><FieldError msg={errors.amount} /></div>
              <div><Label htmlFor="exchangeRate">سعر الصرف</Label><Input id="exchangeRate" type="number" step="0.0001" disabled={editingLocked} value={form.exchangeRate} onChange={e => setForm(f => ({ ...f, exchangeRate: e.target.value }))} className="mt-1 ltr-nums" /></div>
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
                  placeholder="اختر الحساب الذي يُودَع فيه المبلغ"
                />
                <FieldError msg={errors.bankAccountId} />
              </div>
            )}
            {form.paymentMethod === "cheque" && (
              <div className="grid gap-2.5 p-2.5 border rounded-[6px] bg-muted/20">
                <p className="text-sm font-medium">
                  بيانات الشيك — لن تُضاف إلى رصيد المستأجر أو تُسوّى استحقاقاته إلا عند تحصيل الشيك فعلياً من صفحة الشيكات
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div><Label htmlFor="chequeNumber">رقم الشيك *</Label><Input id="chequeNumber" value={form.chequeNumber} onChange={e => { setForm(f => ({ ...f, chequeNumber: e.target.value })); clear("chequeNumber"); }} aria-invalid={!!errors.chequeNumber} className={`mt-1 ltr-nums ${errors.chequeNumber ? "border-destructive" : ""}`} /><FieldError msg={errors.chequeNumber} /></div>
                  <div><Label htmlFor="bankName">بنك الساحب *</Label><Input id="bankName" value={form.bankName} onChange={e => { setForm(f => ({ ...f, bankName: e.target.value })); clear("bankName"); }} aria-invalid={!!errors.bankName} className={`mt-1 ${errors.bankName ? "border-destructive" : ""}`} /><FieldError msg={errors.bankName} /></div>
                  <div><Label htmlFor="chequeDate">تاريخ الشيك *</Label><SmartDateInput id="chequeDate" value={form.chequeDate} onChange={v => { setForm(f => ({ ...f, chequeDate: v })); clear("chequeDate"); }} className="mt-1" invalid={!!errors.chequeDate} /><FieldError msg={errors.chequeDate} /></div>
                  <div><Label htmlFor="dueDate">تاريخ الاستحقاق *</Label><SmartDateInput id="dueDate" value={form.dueDate} onChange={v => { setForm(f => ({ ...f, dueDate: v })); clear("dueDate"); }} className="mt-1" invalid={!!errors.dueDate} /><FieldError msg={errors.dueDate} /></div>
                </div>
                <div><Label htmlFor="accountHolderName">اسم صاحب الحساب</Label><Input id="accountHolderName" value={form.accountHolderName} onChange={e => setForm(f => ({ ...f, accountHolderName: e.target.value }))} className="mt-1" /></div>
                <div>
                  <Label htmlFor="settlementAccountId">حساب التسوية (يُحرَّك عند التحصيل)</Label>
                  <SearchableSelect id="settlementAccountId"
                    className="mt-1"
                    value={form.bankAccountId}
                    onChange={v => setForm(f => ({ ...f, bankAccountId: v }))}
                    options={(bankAccounts as any[]).map((b: any) => ({ value: String(b.id), label: `${b.bankName} — ${b.accountName}` }))}
                    placeholder="الحساب الذي يُودَع فيه عند التحصيل (يمكن تحديده لاحقاً من صفحة الشيكات)"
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
            <AlertDialogDescription>سيُعكس الأثر المحاسبي للسند وتُحرر تخصيصاته عند الاقتضاء. السند المرتبط بشيك محصل أو مرتجع أو فترة محمية يخضع لقيود الخادم.</AlertDialogDescription>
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
