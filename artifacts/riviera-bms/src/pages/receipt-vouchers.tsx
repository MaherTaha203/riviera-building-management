import {ReceiptVoucherForm} from "@/components/ReceiptVoucherForm";
import { Receipt as PageIcon } from "lucide-react";
import { ProfileLink } from "@/components/EntityProfile";
import { useFinancialProfile, VoucherProfile, payMethodLabels, chequeStatusColors, receiptChequeLabels as chequeStatusLabels, FinancialConfirm, useVoucherRegister } from "@/components/FinancialProfile";
import { TenantContextBanner } from "@/components/TenantContextBanner";
import { useTenantContext, useTenantScopeGuard } from "@/lib/tenant-context";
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
import { ReceiptVoucherDoc } from "@/lib/print/documents";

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


// Settle-on-clear redesign: a cheque receipt's tenant/rent-charge effect
// posts only once its auto-created cheque actually clears — these badges
// mirror that status next to the voucher ("قيد التحصيل" while pending).

export default function ReceiptVouchers() {
  const contextId=useTenantContext();
  const validScope=useTenantScopeGuard(contextId);
  usePermissionEffect(()=>{setOpen(false);setDeleteId(null);},[contextId]);
  const { canWrite } = usePermissions();
  const profile=useFinancialProfile("voucherId");
  usePermissionEffect(()=>{setOpen(false);setDeleteId(null);},[profile.id]);
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); setDeleteId(null); } }, [canWrite]);
  const { data: vouchers = [], isLoading, isError, isFetching } = useListReceiptVouchers();
  const selected=(vouchers as any[]).find(v=>v.id===profile.id&&(contextId===null||v.tenantId===contextId));
  const { data: tenants = [] } = useListTenants();
  const { data: contracts = [] } = useListContracts();
  const { data: rates } = useGetExchangeRates();
  const { data: bankAccounts = [] } = useListBankAccounts();


  const del = useDeleteReceiptVoucher();
  const { toast } = useToast();

  const qc = useQueryClient();

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  // Locked once the linked cheque has actually cleared or bounced (settled) —
  // amount/currency/tenant/payment-method must then be corrected via a new
  // voucher, matching the server-side guard in receiptVouchers.ts's PATCH.

  const [deleteId, setDeleteId] = useState<number | null>(null);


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

  const openNew=()=>{setEditing(null);setOpen(true);};
  const openEdit=(v:any)=>{setEditing(v.id);setOpen(true);};
  useOpenNewSignal("/receipt-vouchers",openNew);
  const handleDelete = async () => {
    if (!canWrite) return;
    if (!deleteId) return;
    try {
      await del.mutateAsync({ id: deleteId });
      invalidateFinancial(qc);
      toast({ title: "تم حذف السند" });
      if(deleteId===profile.id)profile.close();
    } catch (e: any) {
      toast({ title: "خطأ", description: e.message, variant: "destructive" });
    } finally {
      setDeleteId(null);
    }
  };

  const print = usePrint();
  const printRegister=useVoucherRegister(filtered,true);

  if (isLoading) return <div className="p-8 text-center animate-pulse text-muted-foreground">جاري التحميل...</div>;

  return (
    <div className="space-y-6">
      {contextId!==null&&<TenantContextBanner tenantId={contextId} path="/receipt-vouchers"/>}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight"><PageIcon size={24} aria-hidden="true" />سندات القبض</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">تسجيل المبالغ المقبوضة</p>
        </div>
        <div className="flex items-center gap-2">
          <PrintExportButton disabled={isLoading || isFetching || isError}
            prints={[{ label: "طباعة السجل", onClick: printRegister }]}
            exportSpec={{ filename: "receipt-vouchers", headers: ["رقم السند","التاريخ","المستلم من","المستأجر","المبلغ","العملة","المبلغ (شيكل)","طريقة الدفع"],
              getRows: () => [...filtered.map((v: any) => [v.voucherNumber, v.date, v.payerName, v.tenantName ?? "", Number(v.amount), v.currency, Number(v.amountILS), v.voided ? `${v.paymentMethod} (معكوس)` : v.paymentMethod]), ["الإجمالي (شيكل)", null, null, null, null, null, filtered.reduce((sum, v: any) => sum + (v.voided ? 0 : Number(v.amountILS)), 0), null]] }}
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
                <TableHead className="rv-center">رقم السند</TableHead>
                <TableHead className="rv-center">التاريخ</TableHead>
                <TableHead>الدافع</TableHead>
                <TableHead className="rv-center">طريقة الدفع</TableHead>
                <TableHead className="rv-money">المبلغ</TableHead>
                <TableHead>ملاحظات</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((v: any) => {
                // A cheque-method receipt settles (credits the tenant) only once
                // its auto-created cheque clears; while pending/bounced the
                // underlying receivable stays open — surfaced here as a badge.
                return (
                <TableRow key={v.id}>
                  <TableCell className="font-mono text-sm ltr-nums"><ProfileLink onClick={()=>profile.show(v.id)}>{v.voucherNumber}</ProfileLink></TableCell>
                  <TableCell className="ltr-nums">{formatDate(v.date)}</TableCell>
                  <TableCell>{v.payerName}{v.tenantName ? ` (${v.tenantName})` : ""}</TableCell>
                  <TableCell className="rv-center">
                    <div className="flex flex-wrap items-center justify-center gap-1">
                      <Badge variant="outline">{payMethodLabels[v.paymentMethod] ?? v.paymentMethod}</Badge>
                      {v.chequeStatus != null && (
                        <Badge variant={chequeStatusColors[v.chequeStatus] ?? "outline"}>{chequeStatusLabels[v.chequeStatus] ?? v.chequeStatus}</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="font-semibold text-emerald-600 rv-money"><span className="ltr-nums">{formatAmount(v.amountILS, "ILS")}{(v as any).voided ? " (معكوس)" : ""}</span></TableCell>
                  <TableCell className="text-muted-foreground text-sm">{v.notes ?? "—"}</TableCell>
                </TableRow>
                );
              })}
              {vouchers.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center py-12">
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
      {!open&&<VoucherProfile {...profile.details(selected,isLoading,isFetching,isError,open||deleteId)} receipt={true} onEdit={()=>openEdit(selected)} onDelete={()=>setDeleteId(selected.id)} onPrint={()=>print(<ReceiptVoucherDoc v={selected}/>,{title:`سند قبض ${selected.voucherNumber}`,refNumber:selected.voucherNumber})}/>}
      {canWrite&&open&&(editing===null||(vouchers as any[]).some(v=>v.id===editing))&&<ReceiptVoucherForm voucher={editing!=null?(vouchers as any[]).find(v=>v.id===editing):undefined} context={contextId!=null?{tenantId:contextId,tenantName:tenants.find(t=>t.id===contextId)?.name}:undefined} onClose={()=>setOpen(false)}/>}

      {/* Delete Confirm */}
      <FinancialConfirm open={deleteId!==null} onClose={()=>setDeleteId(null)} onConfirm={handleDelete} busy={del.isPending} description="سيُعكس الأثر المحاسبي للسند وتُحرر تخصيصاته عند الاقتضاء. السند المرتبط بشيك محصل أو مرتجع أو فترة محمية يخضع لقيود الخادم."/>
    </div>
  );
}
