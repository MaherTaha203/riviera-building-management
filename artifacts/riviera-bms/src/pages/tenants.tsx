import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { useState } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { useOpenNewSignal } from "@/lib/shortcuts";
import { useListTenants, useCreateTenant, useUpdateTenant, useDeleteTenant } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { usePersistedView } from "@/lib/usePersistedView";
import { invalidateFinancial } from "@/lib/invalidate";
import { Plus, Pencil, Trash2, Users, Phone, Mail, CreditCard, Coins } from "lucide-react";
import { usePrint, PrintButton, fmtMoney } from "@/lib/print";
import { ReportTable } from "@/lib/print/documents";
import { formatAmount } from "@/lib/format";
import { useQueryClient } from "@tanstack/react-query";

const emptyForm = { name: "", type: "individual", phone: "", email: "", idNumber: "", address: "", notes: "" };

export default function Tenants() {
  const { canWrite } = usePermissions();
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); setDeleteId(null); } }, [canWrite]);
  const { data: tenants = [], isLoading, isError, isFetching } = useListTenants();
  const create = useCreateTenant();
  const update = useUpdateTenant();
  const del = useDeleteTenant();
  const { toast } = useToast();
  const qc = useQueryClient();

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [form, setForm] = useState({ ...emptyForm });
  const [view, setView, resetView] = usePersistedView("tenants", "filters", { search: "" });
  const { search } = view;

  const openNew = () => { setEditing(null); setForm({ ...emptyForm }); setOpen(true); };
  const openEdit = (t: any) => {
    setEditing(t.id);
    setForm({ name: t.name, type: t.type, phone: t.phone, email: t.email ?? "", idNumber: t.idNumber ?? "", address: t.address ?? "", notes: t.notes ?? "" });
    setOpen(true);
  };

  // F-key / header shortcut: open the "add new" dialog (V1.1 §2)
  useOpenNewSignal("/tenants", openNew);

  const handleSave = async () => {
    if (!canWrite) return;
    try {
      if (editing) {
        await update.mutateAsync({ id: editing, data: form as any });
        toast({ title: "تم التحديث" });
      } else {
        await create.mutateAsync({ data: form as any });
        toast({ title: "تمت الإضافة" });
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
      toast({ title: "تم الحذف" });
    } catch (e: any) {
      toast({ title: "خطأ", description: e.message, variant: "destructive" });
    } finally {
      setDeleteId(null);
    }
  };

  const filtered = (tenants as any[]).filter((t: any) =>
    !search || t.name.includes(search) || t.phone.includes(search)
  );

  const print = usePrint();
  // "balance" is a cumulative total of every receipt ever recorded for the
  // tenant (it only ever increases) — NOT what they currently owe. That is
  // amountDueILS, derived from their rent charges. Keeping the two on separate
  // columns/reports (and never under the ambiguous word "الرصيد" alone) avoids
  // the exact confusion that made a tenant look "settled" while still owing rent.
  const tenantColumns = [
    { label: "الاسم", render: (t: any) => t.name },
    { label: "النوع", render: (t: any) => (t.type === "company" ? "شركة" : "فرد") },
    { label: "الهاتف", render: (t: any) => <span className="ltr-nums">{t.phone}</span> },
    { label: "إجمالي المقبوضات (شيكل)", render: (t: any) => <span className="ltr-nums">{fmtMoney(t.balance, "ILS")}</span> },
  ];
  const dueColumns = [
    { label: "الاسم", render: (t: any) => t.name },
    { label: "النوع", render: (t: any) => (t.type === "company" ? "شركة" : "فرد") },
    { label: "الهاتف", render: (t: any) => <span className="ltr-nums">{t.phone}</span> },
    { label: "المستحق عليه (شيكل)", render: (t: any) => <span className="ltr-nums">{fmtMoney(t.amountDueILS ?? 0, "ILS")}</span> },
  ];
  const printList = () => print(
    <ReportTable columns={tenantColumns} rows={filtered} />,
    { title: "قائمة المستأجرين" },
  );
  const printOutstanding = () => {
    // Outstanding = amountDueILS (unsettled rent charges), never `balance`
    // (historical receipts) — a report titled "outstanding dues" must show
    // what is still owed, not what has already been paid.
    const owing = (tenants as any[]).filter((t: any) => Number(t.amountDueILS ?? 0) > 0);
    print(
      <ReportTable columns={dueColumns} rows={owing} emptyText="لا توجد مبالغ مستحقة"
        footer={<tr><td colSpan={4}>الإجمالي: {fmtMoney(owing.reduce((s, t) => s + Number(t.amountDueILS ?? 0), 0), "ILS")}</td></tr>} />,
      { title: "تقرير الأرصدة المستحقة" },
    );
  };

  if (isLoading) return <div className="p-8 text-center text-muted-foreground animate-pulse">جاري التحميل...</div>;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight">المستأجرون</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">إدارة بيانات المستأجرين</p>
        </div>
        <div className="flex items-center gap-2">
          <PrintExportButton disabled={isLoading || isFetching || isError}
            prints={[
              { label: "طباعة القائمة", onClick: printList },
              { label: "الأرصدة المستحقة", onClick: printOutstanding },
            ]}
            exportSpec={{ label: "قائمة المستأجرين", filename: "tenants", headers: ["الاسم","النوع","الهاتف","البريد","رقم الهوية","إجمالي المقبوضات (شيكل)","المستحق عليه (شيكل)"],
              getRows: () => filtered.map((t: any) => [t.name, t.type === "company" ? "شركة" : "فرد", t.phone ?? "", t.email ?? "", t.idNumber ?? "", Number(t.balance), Number(t.amountDueILS ?? 0)]) }}
            exportSpecs={[{ label: "الأرصدة المستحقة", filename: "tenant-outstanding", headers: ["الاسم","النوع","الهاتف","المستحق عليه (شيكل)"], getRows: () => {
              const owing = (tenants as any[]).filter(t => Number(t.amountDueILS ?? 0) > 0);
              return [...owing.map(t => [t.name, t.type === "company" ? "شركة" : "فرد", t.phone ?? "", Number(t.amountDueILS ?? 0)]), ["الإجمالي", null, null, owing.reduce((sum,t)=>sum+Number(t.amountDueILS ?? 0),0)]];
            }}]}
          />
          <PermissionButton onClick={openNew} className="flex items-center gap-2"><Plus size={16} />إضافة مستأجر</PermissionButton>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <Input placeholder="بحث بالاسم أو الهاتف..." value={search} onChange={e => setView({ search: e.target.value })} className="max-w-sm" />
        {search !== "" && <Button variant="outline" size="sm" onClick={resetView}>إعادة تعيين</Button>}
      </div>

      {(tenants as any[]).length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-16 gap-4">
            <div className="p-4 bg-muted rounded-full"><Users size={32} className="text-muted-foreground" /></div>
            <div className="text-center">
              <p className="font-medium">لا يوجد مستأجرون حالياً</p>
              <p className="text-sm text-muted-foreground mt-1">ابدأ بإضافة المستأجرين في النظام</p>
            </div>
            <PermissionButton onClick={openNew} className="flex items-center gap-2">
              <Plus size={16} />إضافة مستأجر
            </PermissionButton>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {filtered.map((t: any) => (
            <Card key={t.id} className=" ">
              <CardHeader className="pb-2 flex flex-row items-start justify-between">
                <div className="flex items-center gap-2">
                  <div className="p-2 bg-primary/10 rounded-md text-primary"><Users size={18} /></div>
                  <div>
                    <CardTitle className="text-base">{t.name}</CardTitle>
                    <Badge variant="outline" className="text-xs mt-0.5">{t.type === "company" ? "شركة" : "فرد"}</Badge>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-1.5">
                <div className="flex items-center gap-2 text-sm text-muted-foreground"><Phone size={13} /><span className="ltr-nums">{t.phone}</span></div>
                {t.email && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Mail size={13} /><span>{t.email}</span></div>}
                <div className="flex items-center gap-2 text-sm"><CreditCard size={13} />
                  <span className="text-muted-foreground">إجمالي المقبوضات:</span>
                  <span className="font-medium ltr-nums">
                    {formatAmount(Number(t.balance), "ILS")}
                  </span>
                </div>
                {Number(t.amountDueILS ?? 0) > 0 && (
                  <div className="flex items-center gap-2 text-sm">
                    <Coins size={13} />
                    <span className="text-muted-foreground">مستحق عليه:</span>
                    <span className="font-medium ltr-nums text-rose-600">{formatAmount(Number(t.amountDueILS), "ILS")}</span>
                  </div>
                )}
                <div className="flex gap-2 mt-3">
                  <PermissionButton size="sm" variant="outline" onClick={() => openEdit(t)} className="flex-1"><Pencil size={14} className="ml-1" />تعديل</PermissionButton>
                  <PermissionButton size="sm" variant="ghost" className="text-destructive" onClick={() => setDeleteId(t.id)}><Trash2 size={14} /></PermissionButton>
                </div>
              </CardContent>
            </Card>
          ))}
          {filtered.length === 0 && search && (
            <div className="col-span-3 text-center py-12 text-muted-foreground">لا توجد نتائج للبحث</div>
          )}
        </div>
      )}

      {/* Form Dialog */}
      <Dialog open={canWrite && (open)} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[560px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>{editing ? "تعديل مستأجر" : "إضافة مستأجر جديد"}</DialogTitle></DialogHeader>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="sm:col-span-2"><Label htmlFor="qa-tenant-name">الاسم *</Label><Input id="qa-tenant-name" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="mt-1" /></div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <Label>النوع *</Label>
                <Select value={form.type} onValueChange={v => setForm(f => ({ ...f, type: v }))}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="individual">فرد</SelectItem><SelectItem value="company">شركة</SelectItem></SelectContent>
                </Select>
              </div>
              <div><Label htmlFor="qa-tenant-phone">رقم الهاتف *</Label><Input id="qa-tenant-phone" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} className="mt-1 ltr-nums" /></div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div><Label htmlFor="qa-tenant-email">البريد الإلكتروني</Label><Input id="qa-tenant-email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} className="mt-1" /></div>
              <div><Label htmlFor="qa-tenant-id-number">رقم الهوية</Label><Input id="qa-tenant-id-number" value={form.idNumber} onChange={e => setForm(f => ({ ...f, idNumber: e.target.value }))} className="mt-1 ltr-nums" /></div>
            </div>
            <div><Label htmlFor="qa-tenant-address">العنوان</Label><Input id="qa-tenant-address" value={form.address} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} className="mt-1" /></div>
            <div><Label htmlFor="qa-tenant-notes">ملاحظات</Label><Input id="qa-tenant-notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="mt-1" /></div>
          </div>
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <PermissionButton data-save-btn onClick={handleSave} disabled={create.isPending || update.isPending}>{create.isPending || update.isPending ? "جارٍ التنفيذ…" : editing ? "حفظ التعديلات" : "إضافة"}</PermissionButton>
            <Button variant="outline" onClick={() => setOpen(false)}>إلغاء</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirm */}
      <AlertDialog open={canWrite && (deleteId !== null)} onOpenChange={o => { if (!o) setDeleteId(null); }}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle>تأكيد الحذف</AlertDialogTitle>
            <AlertDialogDescription>سيُحذف سجل المستأجر فقط إذا لم تكن له عقود أو سندات قبض أو شيكات مرتبطة. لن تُحذف بيانات مالية مرتبطة تلقائياً.</AlertDialogDescription>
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
