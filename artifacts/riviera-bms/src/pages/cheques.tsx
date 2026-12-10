import { Files as PageIcon } from "lucide-react";
import { ChequeCollectionPanel } from "@/components/ChequeCollectionPanel";
import { ProfileLink } from "@/components/EntityProfile";
import { useFinancialProfile, FinancialProfile, SourceLink, ils, chequeStatusColors as statusColors, chequeLabels as statusLabels, FinancialConfirm } from "@/components/FinancialProfile";
import { TenantContextBanner } from "@/components/TenantContextBanner";
import { useTenantContext, useTenantScopeGuard } from "@/lib/tenant-context";
import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { useMemo, useRef, useState } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { customFetch, useListCheques, useCreateCheque, useUpdateCheque, useDeleteCheque, useListTenants, useGetExchangeRates, useListBankAccounts, useListLegacyUnlinkedCheques, useLegacyLinkCheque } from "@workspace/api-client-react";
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
import { usePersistedView } from "@/lib/usePersistedView";
import { invalidateFinancial } from "@/lib/invalidate";
import { useToast } from "@/hooks/use-toast";
import { useFormErrors } from "@/lib/useFormErrors";
import { FieldError } from "@/components/ui/field-error";
import { Plus, Pencil, Trash2, Link2 } from "lucide-react";
import { usePrint, PrintButton, fmtMoney, fmtDate } from "@/lib/print";
import { ReportTable } from "@/lib/print/documents";
import { dateToIso } from "@/lib/smartDate";
import { formatAmount, formatDate } from "@/lib/format";
import { useQueryClient } from "@tanstack/react-query";

const typeLabels: Record<string, string> = { incoming: "وارد", outgoing: "صادر" };

const emptyForm = { chequeNumber: "", type: "incoming", amount: "", currency: "ILS", exchangeRate: "1", bankName: "", chequeDate: new Date().toISOString().split("T")[0], dueDate: new Date().toISOString().split("T")[0], drawerName: "", tenantId: "", bankAccountId: "", notes: "" };

export default function Cheques() {
  const contextId=useTenantContext();
  const validScope=useTenantScopeGuard(contextId);
  usePermissionEffect(()=>{setOpen(false);setDeleteId(null);setLegacyOpen(false);},[contextId]);
  const { canWrite } = usePermissions();
  const profile=useFinancialProfile("chequeId");
  const [statusId,setStatusId]=useState<number|null>(null);
  const [nextStatus,setNextStatus]=useState<"cleared"|"bounced"|"receipt"|null>(null);
  usePermissionEffect(()=>{setOpen(false);setDeleteId(null);setNextStatus(null);setStatusId(null);},[profile.id,contextId,canWrite]);
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); setDeleteId(null); setLegacyOpen(false); } }, [canWrite]);
  // Type tab (وارد/صادر) drives the query and persists on its own slot.
  const [typeView, setTypeView] = usePersistedView("cheques", "type", { type: "all" });
  const typeFilter = contextId!==null||profile.id!==null?"all":typeView.type;
  const setTypeFilter = (v: string) => setTypeView({ type: v });
  const { data: cheques = [], isLoading, isError, isFetching } = useListCheques(typeFilter !== "all" ? { type: typeFilter as any } : undefined);
  const selected=(cheques as any[]).find(c=>c.id===profile.id&&(contextId===null||c.tenantId===contextId));
  const statusTarget=(cheques as any[]).find(c=>c.id===statusId&&(contextId===null||c.tenantId===contextId));
  const chooseStatus=(c:any,status:"cleared"|"bounced"|"receipt")=>{setStatusId(c.id);setNextStatus(status);};
  const busy=isLoading||isFetching;
  const needsReceipt=selected?.type==="incoming"&&selected?.tenantId!=null&&!selected?.receiptVoucherId;
  const { data: tenants = [] } = useListTenants();
  const { data: rates } = useGetExchangeRates();
  const { data: bankAccounts = [] } = useListBankAccounts();
  const create = useCreateCheque();
  const update = useUpdateCheque();
  const del = useDeleteCheque();
  const { toast } = useToast();
  const { errors, validate, clear, reset } = useFormErrors();
  const qc = useQueryClient();

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [editingLinked, setEditingLinked] = useState(false);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [form, setForm] = useState({ ...emptyForm });

  // Legacy reconciliation (settle-on-clear redesign): cheque-method vouchers
  // saved before this cheque↔voucher link existed, with no cheque row yet.
  const [legacyOpen, setLegacyOpen] = useState(false);
  const { data: legacy, isLoading: legacyLoading } = useListLegacyUnlinkedCheques();
  const legacyLink = useLegacyLinkCheque();
  const [legacyBankAccountId, setLegacyBankAccountId] = useState<Record<string, string>>({});
  const legacyCount = (legacy?.receipts?.length ?? 0) + (legacy?.payments?.length ?? 0);

  const handleLegacyLink = async (voucherType: "receipt" | "payment", voucherId: number, fallbackBankAccountId: number | null) => {
    if (!canWrite) return;
    const key = `${voucherType}-${voucherId}`;
    const chosen = legacyBankAccountId[key] ? Number(legacyBankAccountId[key]) : (fallbackBankAccountId ?? null);
    if (!chosen) {
      toast({ title: "اختر حساب التسوية (البنكي) لهذا الشيك أولاً", variant: "destructive" });
      return;
    }
    try {
      await legacyLink.mutateAsync({ data: { voucherType, voucherId, bankAccountId: chosen } as any });
      invalidateFinancial(qc);
      toast({ title: "تم ربط الشيك وتحديث رصيد البنك" });
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
  };

  // Advanced combinable filters (V1.1 §8) — combined with the type buttons above.
  const [view, setView, resetFilters] = usePersistedView("cheques", "filters",
    { from: "", to: "", status: "all", bank: "all" });
  const { from: fFrom, to: fTo, status: fStatus, bank: fBank } = view;
  const banks = useMemo(() => [...new Set((cheques as any[]).map((c: any) => c.bankName).filter(Boolean))].sort(), [cheques]);
  const filtered = useMemo(() => (cheques as any[]).filter((c: any) => {
    if(contextId!==null)return c.tenantId===contextId;
    if (fFrom && c.dueDate < fFrom) return false;
    if (fTo && c.dueDate > fTo) return false;
    if (fStatus !== "all" && c.status !== fStatus) return false;
    if (fBank !== "all" && c.bankName !== fBank) return false;
    return true;
  }), [cheques, fFrom, fTo, fStatus, fBank, contextId]);

  const rateForCurrency = (cur: string) => cur === "USD" ? Number(rates?.usdToILS ?? 3.7) : cur === "JOD" ? Number(rates?.jodToILS ?? 5.22) : 1;
  const amountILS = Number(form.amount) * Number(form.exchangeRate);

  const handleSave = async () => {
    if (!canWrite) return;
    if(!validScope(form.tenantId))return;
    if (!validate({
      chequeNumber: !form.chequeNumber.trim() ? "رقم الشيك مطلوب" : "",
      drawerName: !form.drawerName.trim() ? "اسم المسحوب عليه مطلوب" : "",
      bankName: !form.bankName.trim() ? "اسم البنك مطلوب" : "",
      chequeDate: !form.chequeDate ? "تاريخ الشيك مطلوب" : "",
      dueDate: !form.dueDate ? "تاريخ الاستحقاق مطلوب" : "",
      amount: !(Number(form.amount) > 0) ? "أدخل مبلغاً أكبر من صفر" : "",
    })) {
      toast({ title: "يرجى إكمال الحقول المطلوبة", variant: "destructive" });
      return;
    }
    // A cheque linked to the voucher it was auto-created from locks its
    // amount/currency/exchangeRate/type/tenant: the voucher is the single
    // source of truth for those (correct them there instead). Omitting the
    // keys entirely (not just leaving the fields disabled) keeps the PATCH
    // payload itself from tripping the server's same guard on an edit that
    // only touches, say, the settlement account or notes.
    const payload: Record<string, unknown> = {
      chequeNumber: form.chequeNumber,
      bankName: form.bankName,
      chequeDate: form.chequeDate,
      dueDate: form.dueDate,
      drawerName: form.drawerName,
      bankAccountId: form.bankAccountId ? Number(form.bankAccountId) : null,
      notes: form.notes || null,
    };
    if (!editingLinked) {
      payload.type = form.type;
      payload.amount = Number(form.amount);
      payload.currency = form.currency;
      payload.exchangeRate = Number(form.exchangeRate);
      payload.amountILS = amountILS;
      payload.tenantId = form.tenantId ? Number(form.tenantId) : null;
    }
    try {
      if (editing != null) {
        await update.mutateAsync({ id: editing, data: payload as any });
        toast({ title: "تم تعديل الشيك" });
      } else {
        await create.mutateAsync({ data: payload as any });
        toast({ title: "تمت إضافة الشيك" });
      }
      invalidateFinancial(qc);
      setOpen(false);
      setEditing(null);
      setEditingLinked(false);
      setForm({ ...emptyForm });
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
  };

  const openEdit = (c: any) => {
    setEditing(c.id);
    setEditingLinked(!!(c.receiptVoucherId || c.paymentVoucherId));
    reset();
    setForm({
      chequeNumber: c.chequeNumber ?? "",
      type: c.type ?? "incoming",
      amount: String(c.amount ?? ""),
      currency: c.currency ?? "ILS",
      exchangeRate: String(c.exchangeRate ?? "1"),
      bankName: c.bankName ?? "",
      chequeDate: c.chequeDate ?? new Date().toISOString().split("T")[0],
      dueDate: c.dueDate ?? new Date().toISOString().split("T")[0],
      drawerName: c.drawerName ?? "",
      tenantId: c.tenantId ? String(c.tenantId) : "",
      bankAccountId: c.bankAccountId ? String(c.bankAccountId) : "",
      notes: c.notes ?? "",
    });
    setOpen(true);
  };

  const handleDelete = async () => {
    if (!canWrite) return;
    if (deleteId == null) return;
    try {
      await del.mutateAsync({ id: deleteId });
      invalidateFinancial(qc);
      toast({ title: "تم حذف الشيك" });
      if(deleteId===profile.id)profile.close();
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
    finally { setDeleteId(null); }
  };

  const statusLock=useRef(false);
  const changeStatus = async (id: number, status: string) => {
    if (!canWrite || statusLock.current || statusTarget?.id!==id || statusTarget.status!=="pending" || busy || isError) return;
    statusLock.current=true;
    try {
      if(status==="receipt")await customFetch("/api/cheques/"+id+"/receipt",{method:"POST",body:JSON.stringify({date:dateToIso(new Date())})});
      else await update.mutateAsync({ id, data: { status } as any });
      toast({ title: "تم تحديث الحالة" });
      await invalidateFinancial(qc);
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
    finally { statusLock.current=false;setNextStatus(null);setStatusId(null); }
  };

  const print = usePrint();
  const printList = () => print(
    <ReportTable
      columns={[
        { label: "رقم الشيك", render: (c: any) => <span className="ltr-nums">{c.chequeNumber}</span> },
        { label: "النوع", render: (c: any) => typeLabels[c.type] ?? c.type },
        { label: "البنك", render: (c: any) => c.bankName },
        { label: "الاستحقاق", render: (c: any) => <span className="ltr-nums">{fmtDate(c.dueDate)}</span> },
        { label: "المبلغ (شيكل)", render: (c: any) => <span className="ltr-nums">{fmtMoney(c.amountILS, "ILS")}</span> },
        { label: "الحالة", render: (c: any) => statusLabels[c.status] ?? c.status },
      ]}
      rows={filtered}
    />,
    { title: "قائمة الشيكات" },
  );

  if (isLoading) return <div className="p-8 text-center animate-pulse text-muted-foreground">جاري التحميل...</div>;

  return (
    <div className="space-y-6">
      {contextId!==null&&<TenantContextBanner tenantId={contextId} path="/cheques"/>}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div><h1 className="text-2xl font-extrabold tracking-tight"><PageIcon size={24} aria-hidden="true" />الشيكات</h1><p className="text-muted-foreground mt-1 text-[12.5px]">إدارة الشيكات الواردة والصادرة</p></div>
        <div className="flex items-center gap-2">
          <PrintExportButton disabled={isLoading || isFetching || isError}
            prints={[{ label: "طباعة القائمة", onClick: printList }]}
            exportSpec={{ filename: "cheques", headers: ["رقم الشيك","النوع","الساحب","البنك","تاريخ الاستحقاق","المبلغ (شيكل)","الحالة"],
              getRows: () => filtered.map((c: any) => [c.chequeNumber, c.type, c.drawerName, c.bankName, c.dueDate, Number(c.amountILS), c.status]) }}
          />
          {contextId===null&&<PermissionButton variant="outline" onClick={() => setLegacyOpen(true)} className="flex items-center gap-2">
            <Link2 size={16} />ربط شيكات قديمة{legacyCount > 0 ? ` (${legacyCount})` : ""}
          </PermissionButton>}
          <PermissionButton onClick={() => { setEditing(null); setEditingLinked(false); setForm({ ...emptyForm, tenantId:contextId===null?"":String(contextId), drawerName:tenants.find(t=>t.id===contextId)?.name??"" }); reset(); setOpen(true); }} className="flex items-center gap-2"><Plus size={16} />إضافة شيك</PermissionButton>
        </div>
      </div>

      {contextId===null&&<><div className="flex gap-2">
        {["all", "incoming", "outgoing"].map(t => (
          <Button key={t} variant={typeFilter === t ? "default" : "outline"} size="sm" onClick={() => setTypeFilter(t)}>
            {t === "all" ? "الكل" : typeLabels[t]}
          </Button>
        ))}
      </div>

      <FilterBar
        from={fFrom} to={fTo} onFrom={v => setView({ from: v })} onTo={v => setView({ to: v })} dateLabel="الاستحقاق"
        selects={[
          { key: "status", label: "الحالة", value: fStatus, onChange: v => setView({ status: v }),
            options: [{ value: "all", label: "الكل" }, { value: "pending", label: "معلق" }, { value: "cleared", label: "محصّل" }, { value: "bounced", label: "مرتجع" }] },
          { key: "bank", label: "البنك", value: fBank, onChange: v => setView({ bank: v }),
            options: [{ value: "all", label: "الكل" }, ...banks.map((b) => ({ value: b, label: b }))] },
        ]}
        onReset={resetFilters}
        resultCount={filtered.length}
      /></>}

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="rv-center">رقم الشيك</TableHead>
                <TableHead className="rv-center">النوع</TableHead>
                <TableHead>المسحوب عليه/المستفيد</TableHead>
                <TableHead>البنك</TableHead>
                <TableHead className="rv-center">السند المرتبط</TableHead>
                <TableHead className="rv-center">تاريخ الاستحقاق</TableHead>
                <TableHead className="rv-money">المبلغ</TableHead>
                <TableHead className="rv-center">الحالة</TableHead>{canWrite&&<TableHead className="rv-center">الإجراءات</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((c: any) => {
                return (
                <TableRow key={c.id}>
                  <TableCell className="font-mono ltr-nums text-sm"><ProfileLink onClick={()=>profile.show(c.id)}>{c.chequeNumber}</ProfileLink></TableCell>
                  <TableCell className="rv-center"><Badge variant={c.type === "incoming" ? "default" : "outline"}>{typeLabels[c.type]}</Badge></TableCell>
                  <TableCell>{c.drawerName}{c.tenantName ? ` (${c.tenantName})` : ""}</TableCell>
                  <TableCell>{c.bankName}</TableCell>
                  <TableCell className="font-mono ltr-nums text-xs text-muted-foreground">{c.voucherNumber ?? "—"}</TableCell>
                  <TableCell className="ltr-nums">{formatDate(c.dueDate)}</TableCell>
                  <TableCell className="font-semibold rv-money"><span className="ltr-nums">{formatAmount(c.amountILS, "ILS")}</span></TableCell>
                  <TableCell className="rv-center"><Badge variant={statusColors[c.status] ?? "outline"}>{statusLabels[c.status] ?? c.status}</Badge></TableCell>{canWrite&&<TableCell className="rv-center"><div className="flex flex-wrap justify-center gap-1">{c.paymentInstallmentId?<PermissionButton size="sm" disabled={busy||isError||!!nextStatus} onClick={()=>profile.show(c.id)}>سجل التحصيل</PermissionButton>:<><PermissionButton size="sm" variant="outline" disabled={busy||isError||!!nextStatus} onClick={()=>openEdit(c)}>تعديل الشيك</PermissionButton>{c.status==="pending"&&<><PermissionButton size="sm" disabled={busy||isError||!!nextStatus||update.isPending} onClick={()=>chooseStatus(c,c.type==="incoming"&&c.tenantId!=null&&!c.receiptVoucherId?"receipt":"cleared")}>{c.type==="incoming"&&c.tenantId!=null&&!c.receiptVoucherId?"إنشاء سند قبض":"محصل"}</PermissionButton><PermissionButton size="sm" variant="outline" disabled={busy||isError||!!nextStatus||update.isPending} onClick={()=>chooseStatus(c,"bounced")}>مرتجع</PermissionButton></>}</>}</div></TableCell>}
                </TableRow>
                );
              })}
              {cheques.length === 0 && <TableRow><TableCell colSpan={canWrite?9:8} className="text-center py-8 text-muted-foreground">لا توجد شيكات</TableCell></TableRow>}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <FinancialProfile {...profile.details(selected,isLoading,isFetching,isError,open||deleteId||nextStatus)} title={"ملف الشيك — "+(selected?.chequeNumber??"#"+profile.id)} testId="cheque-center" fields={selected?[
        ["النوع",typeLabels[selected.type]],["الحالة",statusLabels[selected.status]],["المبلغ",formatAmount(selected.amount,selected.currency)],["المبلغ الأصلي بالشيكل",ils(selected.amountILS)],["التحصيل الفعلي",selected.actualCollectedILS==null?"—":ils(selected.actualCollectedILS)],["تاريخ الشيك",formatDate(selected.chequeDate)],["تاريخ الاستحقاق",formatDate(selected.dueDate)],["الطرف",selected.drawerName],["المستأجر",<SourceLink path="/tenants" idKey="tenantId" id={selected.tenantId}>{selected.tenantName??"—"}</SourceLink>],["البنك",selected.bankName],["الحساب البنكي",<SourceLink path="/bank-accounts" idKey="bankId" id={selected.bankAccountId}>{selected.bankAccountId?"#"+selected.bankAccountId:"—"}</SourceLink>],["السند المرتبط",<SourceLink path={selected.receiptVoucherId?"/receipt-vouchers":"/payment-vouchers"} idKey="voucherId" id={selected.receiptVoucherId??selected.paymentVoucherId}>{selected.voucherNumber??"—"}</SourceLink>],["ملاحظات",selected.notes]
      ]:[]}>
        {selected?.paymentInstallmentId?<ChequeCollectionPanel key={selected.id} cheque={selected} banks={bankAccounts as any[]}/>:<>
        {selected?.status==="pending"&&<><PermissionButton disabled={busy||update.isPending} onClick={()=>chooseStatus(selected,needsReceipt?"receipt":"cleared")}>{needsReceipt?"إنشاء سند قبض":"محصل"}</PermissionButton><PermissionButton disabled={busy||update.isPending} variant="destructive" onClick={()=>chooseStatus(selected,"bounced")}>مرتجع</PermissionButton></>}
        <PermissionButton disabled={busy} onClick={()=>openEdit(selected)}>تعديل الشيك</PermissionButton>
        <PermissionButton variant="destructive" disabled={busy||!!(selected?.receiptVoucherId||selected?.paymentVoucherId)} onClick={()=>setDeleteId(selected.id)}>حذف الشيك</PermissionButton></>}
      </FinancialProfile>
      <FinancialConfirm open={nextStatus!==null} onClose={()=>{if(!statusLock.current){setNextStatus(null);setStatusId(null);}}} title={nextStatus==="receipt"?"ربط الشيك بسند قبض":"تأكيد تغيير حالة الشيك"} description={nextStatus==="receipt"?"سيُنشأ سند بتاريخ اليوم للشيك نفسه دون تحصيل أو أثر مالي.": "سيتم تسجيل حالة "+(nextStatus==="cleared"?"محصل":"مرتجع")+" للشيك المحدد وتطبيق أثرها المحاسبي وفق قواعد الخادم."} busy={busy||update.isPending||statusTarget?.status!=="pending"||isError} action="تأكيد" cancel="تراجع" danger={false} onConfirm={()=>{if(statusTarget&&nextStatus)void changeStatus(statusTarget.id,nextStatus);}}/>
      <Dialog open={canWrite && (open)} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[620px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>{editing != null ? "تعديل الشيك" : "إضافة شيك جديد"}</DialogTitle></DialogHeader>
          {editingLinked && (
            <p className="text-xs rounded-md bg-muted px-3 py-2 text-muted-foreground">
              هذا الشيك مرتبط بسند؛ عدّل المبلغ أو العملة أو النوع أو المستأجر من السند نفسه. الحقول الأخرى (الحالة، حساب التسوية، تفاصيل الشيك) تبقى قابلة للتعديل هنا.
            </p>
          )}
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div><Label>رقم الشيك *</Label><Input id="chequeNumber" value={form.chequeNumber} onChange={e => { setForm(f => ({ ...f, chequeNumber: e.target.value })); clear("chequeNumber"); }} aria-invalid={!!errors.chequeNumber} className={`mt-1 ltr-nums ${errors.chequeNumber ? "border-destructive" : ""}`} /><FieldError msg={errors.chequeNumber} /></div>
              <div>
                <Label>النوع *</Label>
                <Select value={form.type} onValueChange={v => setForm(f => ({ ...f, type: v }))} disabled={editingLinked}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="incoming">وارد</SelectItem><SelectItem value="outgoing">صادر</SelectItem></SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div><Label>اسم المسحوب عليه *</Label><Input id="drawerName" value={form.drawerName} onChange={e => { setForm(f => ({ ...f, drawerName: e.target.value })); clear("drawerName"); }} aria-invalid={!!errors.drawerName} className={`mt-1 ${errors.drawerName ? "border-destructive" : ""}`} /><FieldError msg={errors.drawerName} /></div>
              <div><Label>البنك *</Label><Input id="bankName" value={form.bankName} onChange={e => { setForm(f => ({ ...f, bankName: e.target.value })); clear("bankName"); }} aria-invalid={!!errors.bankName} className={`mt-1 ${errors.bankName ? "border-destructive" : ""}`} /><FieldError msg={errors.bankName} /></div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div><Label>تاريخ الشيك *</Label><SmartDateInput id="chequeDate" value={form.chequeDate} onChange={v => { setForm(f => ({ ...f, chequeDate: v })); clear("chequeDate"); }} className="mt-1" invalid={!!errors.chequeDate} /><FieldError msg={errors.chequeDate} /></div>
              <div><Label>تاريخ الاستحقاق *</Label><SmartDateInput id="dueDate" value={form.dueDate} onChange={v => { setForm(f => ({ ...f, dueDate: v })); clear("dueDate"); }} className="mt-1" invalid={!!errors.dueDate} /><FieldError msg={errors.dueDate} /></div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <Label>العملة *</Label>
                <Select value={form.currency} onValueChange={c => setForm(f => ({ ...f, currency: c, exchangeRate: String(rateForCurrency(c)) }))} disabled={editingLinked}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="ILS">₪ ILS</SelectItem><SelectItem value="USD">$ USD</SelectItem><SelectItem value="JOD">JD JOD</SelectItem></SelectContent>
                </Select>
              </div>
              <div><Label>المبلغ *</Label><Input id="amount" type="number" disabled={editingLinked} value={form.amount} onChange={e => { setForm(f => ({ ...f, amount: e.target.value })); clear("amount"); }} aria-invalid={!!errors.amount} className={`mt-1 ltr-nums ${errors.amount ? "border-destructive" : ""}`} /><FieldError msg={errors.amount} /></div>
              <div><Label>سعر الصرف</Label><Input type="number" step="0.0001" disabled={editingLinked} value={form.exchangeRate} onChange={e => setForm(f => ({ ...f, exchangeRate: e.target.value }))} className="mt-1 ltr-nums" /></div>
            </div>
            <div>
              <Label>المستأجر (إن وجد)</Label>
              <SearchableSelect
                className="mt-1"
                disabled={editingLinked||contextId!==null}
                value={form.tenantId}
                onChange={v => setForm(f => ({ ...f, tenantId: v }))}
                options={(tenants as any[]).map((t: any) => ({ value: String(t.id), label: t.name }))}
                placeholder="اختر مستأجراً"
              />
            </div>
            <div>
              <Label>حساب التسوية (يُحرَّك عند التحصيل)</Label>
              <SearchableSelect
                className="mt-1"
                value={form.bankAccountId}
                onChange={v => setForm(f => ({ ...f, bankAccountId: v }))}
                options={(bankAccounts as any[]).map((b: any) => ({ value: String(b.id), label: `${b.bankName} — ${b.accountName}` }))}
                placeholder={form.type === "incoming" ? "الحساب الذي يُودَع فيه عند التحصيل" : "الحساب الذي يُخصم منه عند التحصيل"}
              />
            </div>
            <div><Label>ملاحظات</Label><Input value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="mt-1" /></div>
          </div>
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <PermissionButton onClick={handleSave} disabled={create.isPending || update.isPending}>{create.isPending || update.isPending ? "جارٍ التنفيذ…" : editing != null ? "حفظ التعديلات" : "إضافة"}</PermissionButton>
            <Button variant="outline" onClick={() => setOpen(false)}>إلغاء</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <FinancialConfirm open={deleteId!==null} onClose={()=>setDeleteId(null)} onConfirm={handleDelete} busy={del.isPending} description="لا يمكن حذف شيك مرتبط بسند مباشرة. يُعكس أثر الشيك المستقل عند السماح بالحذف؛ وتظل حماية الفترات سارية."/>

      <Dialog open={canWrite && (legacyOpen)} onOpenChange={setLegacyOpen}>
        <DialogContent className="sm:max-w-2xl flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7">
            <DialogTitle>ربط شيكات قديمة</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            سندات قبض/صرف سُجّلت بطريقة الدفع «شيك» قبل اعتماد ربط الشيكات بالسندات، وليس لها سجل شيك بعد.
            استخدم هذا فقط للشيك الذي تحصّل أو صُرف فعلياً — فالربط يسجّل أثره على رصيد البنك فوراً كـ«محصّل».
            أما الشيك الذي ما زال معلّقاً فعلياً فيحتاج تصحيحاً يدوياً بدل ذلك.
          </p>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            {legacyLoading && <p className="text-sm text-muted-foreground text-center py-4">جاري التحميل...</p>}
            {!legacyLoading && legacyCount === 0 && (
              <p className="text-sm text-muted-foreground text-center py-6">لا توجد سندات شيك قديمة بحاجة إلى ربط.</p>
            )}
            {!!legacy?.receipts?.length && (
              <div>
                <h3 className="text-sm font-semibold mb-2">سندات قبض ({legacy.receipts.length})</h3>
                <div className="space-y-2">
                  {legacy.receipts.map((v: any) => {
                    const key = `receipt-${v.id}`;
                    return (
                      <div key={key} className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-md border p-2">
                        <div className="flex-1 text-sm">
                          <div className="font-mono ltr-nums">{v.voucherNumber} — {formatDate(v.date)}</div>
                          <div className="text-muted-foreground">{v.payerName}{v.tenantName ? ` (${v.tenantName})` : ""} · شيك #{v.chequeNumber} · {v.bankName} · <span className="font-semibold ltr-nums">{formatAmount(v.amountILS, "ILS")}</span></div>
                        </div>
                        <SearchableSelect
                          className="w-full sm:w-56"
                          value={legacyBankAccountId[key] ?? ""}
                          onChange={val => setLegacyBankAccountId(m => ({ ...m, [key]: val }))}
                          options={(bankAccounts as any[]).map((b: any) => ({ value: String(b.id), label: `${b.bankName} — ${b.accountName}` }))}
                          placeholder="حساب التسوية"
                        />
                        <PermissionButton size="sm" disabled={legacyLink.isPending} onClick={() => handleLegacyLink("receipt", v.id, null)}>ربط كمحصّل</PermissionButton>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {!!legacy?.payments?.length && (
              <div>
                <h3 className="text-sm font-semibold mb-2">سندات صرف ({legacy.payments.length})</h3>
                <div className="space-y-2">
                  {legacy.payments.map((v: any) => {
                    const key = `payment-${v.id}`;
                    return (
                      <div key={key} className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-md border p-2">
                        <div className="flex-1 text-sm">
                          <div className="font-mono ltr-nums">{v.voucherNumber} — {formatDate(v.date)}</div>
                          <div className="text-muted-foreground">{v.beneficiaryName} · شيك #{v.chequeNumber} · {v.bankName} · <span className="font-semibold ltr-nums">{formatAmount(v.amountILS, "ILS")}</span></div>
                        </div>
                        <SearchableSelect
                          className="w-full sm:w-56"
                          value={legacyBankAccountId[key] ?? ""}
                          onChange={val => setLegacyBankAccountId(m => ({ ...m, [key]: val }))}
                          options={(bankAccounts as any[]).map((b: any) => ({ value: String(b.id), label: `${b.bankName} — ${b.accountName}` }))}
                          placeholder="حساب التسوية"
                        />
                        <PermissionButton size="sm" disabled={legacyLink.isPending} onClick={() => handleLegacyLink("payment", v.id, null)}>ربط كمصروف</PermissionButton>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
          <DialogFooter className="shrink-0 border-t pt-3">
            <Button variant="outline" onClick={() => setLegacyOpen(false)}>إغلاق</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
