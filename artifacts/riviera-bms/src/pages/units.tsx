import { useLocation } from "wouter";
import { EntityProfile, ProfileFields, ProfileLink } from "@/components/EntityProfile";
import { entityPath, tenantPath, useEntityContext } from "@/lib/tenant-context";
import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { useState } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { useListUnits, useListContracts, useCreateUnit, useUpdateUnit, useDeleteUnit } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { FormShell, FormGrid, FormField, FormDetails, compactControl } from "@/components/ui/form-shell";
import { useFormErrors } from "@/lib/useFormErrors";
import { useSafeSubmit } from "@/lib/useSafeSubmit";
import { parseDecimal } from "@/lib/form-values";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { usePersistedView } from "@/lib/usePersistedView";
import { invalidateFinancial } from "@/lib/invalidate";
import { Plus, Building2 } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { usePrint, PrintButton } from "@/lib/print";
import { ReportTable } from "@/lib/print/documents";

const statusLabels: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  occupied: { label: "مؤجرة", variant: "default" },
  vacant: { label: "شاغرة", variant: "secondary" },
  maintenance: { label: "صيانة", variant: "destructive" },
};

const typeLabels: Record<string, string> = {
  office: "مكتب",
  shop: "محل تجاري",
  warehouse: "مستودع",
  apartment: "شقة",
  other: "أخرى",
};

const emptyForm = { unitNumber: "", floor: "", type: "office", area: "", status: "vacant", description: "" };

export default function Units() {
  const { canWrite } = usePermissions();
  const unitId=useEntityContext("unitId");
  const [,navigate]=useLocation();
  const closeProfile=()=>navigate("/units");
  usePermissionEffect(()=>{setOpen(false);setDeleteId(null);},[unitId]);
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); setDeleteId(null); } }, [canWrite]);
  const { data: units = [], isLoading, isError, isFetching } = useListUnits();
  const selected=units.find(u=>u.id===unitId);
  const ready=!!selected&&!isFetching&&!isError;
  const contracts=useListContracts({query:{enabled:unitId!==null}} as any);
  const related=(contracts.data??[]).filter(c=>c.unitId===unitId);
  const createUnit = useCreateUnit();
  const updateUnit = useUpdateUnit();
  const deleteUnit = useDeleteUnit();
  const { toast } = useToast();
  const qc = useQueryClient();

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [form, setForm] = useState({ ...emptyForm });
  const safe = useSafeSubmit();
  const { errors, validate, clear, reset: resetErrors } = useFormErrors();
  const [view, setView, resetView] = usePersistedView("units", "filters", { search: "", status: "all" });
  const { search, status: statusFilter } = view;

  const openNew = () => { if (!safe.reset()) return; resetErrors(); setEditing(null); setForm({ ...emptyForm }); setOpen(true); };
  const openEdit = (u: any) => {
    if (!safe.reset()) return;
    resetErrors();
    setEditing(u.id);
    setForm({ unitNumber: u.unitNumber, floor: u.floor, type: u.type, area: String(u.area), status: u.status, description: u.description ?? "" });
    setOpen(true);
  };

  const closeForm = (next: boolean) => {
    if (safe.isPending()) return;
    setOpen(next);
    if (!next) { safe.reset(); resetErrors(); setForm({ ...emptyForm }); setEditing(null); }
  };
  const handleSave = async () => {
    if (!canWrite) return;
    // Preserve the identifier and the existing free-text floor/status policy.
    // Area must fit numeric(10,2) exactly; no rounding of excess decimals.
    const area = parseDecimal(form.area, 2, 8);
    if (!validate({
      "qa-unit-number": form.unitNumber.trim() ? "" : "رقم الوحدة مطلوب",
      "qa-unit-floor": form.floor.trim() ? "" : "الطابق مطلوب",
      "qa-unit-area": area !== null && area > 0n ? "" : "أدخل مساحة موجبة بمنزلتين كحد أقصى",
    }) || area === null) return;
    const payload = { ...form, area: Number(area) / 100 };
    const saved = await safe.run(async () => {
      if (editing !== null) await updateUnit.mutateAsync({ id: editing, data: payload as any });
      else await createUnit.mutateAsync({ data: payload as any });
    });
    if (!saved) return;
    toast({ title: editing !== null ? "تم التحديث" : "تمت الإضافة", description: editing !== null ? "تم تحديث الوحدة بنجاح" : "تمت إضافة الوحدة بنجاح" });
    closeForm(false);
    // A refetch failure must not cause a second successful write to be retried.
    void invalidateFinancial(qc).catch(() => toast({ title: "تم الحفظ", description: "تعذر تحديث العرض؛ حدّث الصفحة للتحقق من السجل.", variant: "destructive" }));
  };

  const handleDelete = async () => {
    if (!canWrite) return;
    if (!deleteId) return;
    try {
      await deleteUnit.mutateAsync({ id: deleteId });
      invalidateFinancial(qc);
      toast({ title: "تم الحذف" });
      if(deleteId===unitId)closeProfile();
    } catch (e: any) {
      toast({ title: "خطأ", description: e.message, variant: "destructive" });
    } finally {
      setDeleteId(null);
    }
  };

  const print = usePrint();
  if (isLoading) return <div className="p-8 text-center text-muted-foreground animate-pulse">جاري التحميل...</div>;

  const q = search.trim();
  const filtered = (units as any[]).filter((u: any) =>
    (statusFilter === "all" || u.status === statusFilter) &&
    (!q || String(u.unitNumber).includes(q) || String(u.floor).includes(q) || (u.description ?? "").includes(q))
  );

  const printList = () => print(
    <ReportTable
      columns={[
        { label: "رقم الوحدة", render: (u: any) => <span className="ltr-nums">{u.unitNumber}</span> },
        { label: "الطابق", render: (u: any) => <span className="ltr-nums">{u.floor}</span> },
        { label: "النوع", render: (u: any) => typeLabels[u.type] ?? u.type },
        { label: "المساحة (م²)", render: (u: any) => <span className="ltr-nums">{u.area}</span> },
        { label: "الحالة", render: (u: any) => statusLabels[u.status]?.label ?? u.status },
        { label: "الوصف", render: (u: any) => u.description ?? "" },
      ]}
      rows={filtered}
    />,
    { title: "قائمة الوحدات" },
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight">الوحدات</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">إدارة وحدات عمارة الريفييرا</p>
        </div>
        <div className="flex items-center gap-2">
          <PrintExportButton disabled={isLoading || isFetching || isError}
            prints={[{ label: "طباعة القائمة", onClick: printList }]}
            exportSpec={{ filename: "units", headers: ["رقم الوحدة","الطابق","النوع","المساحة","الحالة","الوصف"],
              getRows: () => filtered.map((u: any) => [String(u.unitNumber), u.floor, typeLabels[u.type] ?? u.type, Number(u.area), statusLabels[u.status]?.label ?? u.status, u.description ?? ""]) }}
          />
          <PermissionButton onClick={openNew} className="flex items-center gap-2">
            <Plus size={16} />إضافة وحدة
          </PermissionButton>
        </div>
      </div>

      {(units as any[]).length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <Input placeholder="بحث برقم الوحدة أو الطابق..." value={search} onChange={e => setView({ search: e.target.value })} className="max-w-sm" />
          <Select value={statusFilter} onValueChange={v => setView({ status: v })}>
            <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">كل الحالات</SelectItem>
              <SelectItem value="vacant">شاغرة</SelectItem>
              <SelectItem value="occupied">مؤجرة</SelectItem>
              <SelectItem value="maintenance">صيانة</SelectItem>
            </SelectContent>
          </Select>
          {(search !== "" || statusFilter !== "all") && (
            <Button variant="outline" size="sm" onClick={resetView}>إعادة تعيين</Button>
          )}
          <span className="text-sm text-muted-foreground ltr-nums">{filtered.length} / {(units as any[]).length}</span>
        </div>
      )}

      {(units as any[]).length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-16 gap-4">
            <div className="p-4 bg-muted rounded-full"><Building2 size={32} className="text-muted-foreground" /></div>
            <div className="text-center">
              <p className="font-medium">لا توجد وحدات حالياً</p>
              <p className="text-sm text-muted-foreground mt-1">ابدأ بإضافة الوحدات في العمارة</p>
            </div>
            <PermissionButton onClick={openNew} className="flex items-center gap-2">
              <Plus size={16} />إضافة وحدة
            </PermissionButton>
          </CardContent>
        </Card>
      ) : filtered.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-muted-foreground">لا توجد وحدات مطابقة للبحث</CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {filtered.map((u: any) => {
            const st = statusLabels[u.status] ?? { label: u.status, variant: "outline" as const };
            return (
              <Card key={u.id} className=" ">
                <CardHeader className="pb-2 flex flex-row items-start justify-between">
                  <div className="flex items-center gap-2">
                    <div className="p-2 bg-primary/10 rounded-md text-primary"><Building2 size={18} /></div>
                    <div>
                      <CardTitle className="text-base ltr-nums"><ProfileLink onClick={()=>navigate(entityPath("/units","unitId",u.id))}>وحدة {u.unitNumber}</ProfileLink></CardTitle>
                      <p className="text-xs text-muted-foreground">الطابق {u.floor} • {typeLabels[u.type] ?? u.type}</p>
                    </div>
                  </div>
                  <Badge variant={st.variant}>{st.label}</Badge>
                </CardHeader>
                <CardContent>
                  <p className="text-sm text-muted-foreground ltr-nums">المساحة: {u.area} م²</p>
                  {u.description && <p className="text-sm mt-1 text-muted-foreground truncate">{u.description}</p>}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {unitId!==null&&<EntityProfile title={"ملف الوحدة — "+(selected?.unitNumber??"#"+unitId)} description={!canWrite?"للاطلاع فقط":"بيانات الوحدة والعقود المرتبطة"} testId="unit-center" onClose={()=>{if(!open&&!deleteId)closeProfile();}}>
        {selected?<><ProfileFields fields={[["رقم الوحدة",selected.unitNumber],["الطابق",selected.floor],["النوع",typeLabels[selected.type]??selected.type],["المساحة (م²)",selected.area],["الحالة",statusLabels[selected.status]?.label??selected.status],["الوصف",selected.description]]}/>
        <div className="flex flex-wrap gap-2">
          <PermissionButton disabled={!ready} onClick={()=>openEdit(selected)}>تعديل الوحدة</PermissionButton>
          <PermissionButton variant="destructive" disabled={!ready||contracts.isError||contracts.isFetching||related.length>0} onClick={()=>setDeleteId(selected.id)}>حذف الوحدة</PermissionButton>
          <Button variant="outline" onClick={()=>navigate(entityPath("/contracts","unitId",selected.id))}>إدارة عقود الوحدة</Button>
        </div>
        <h3 className="font-medium border-t pt-2">العقود المرتبطة</h3>
        {contracts.isError?<p role="alert">تعذر تحميل العقود <Button size="sm" variant="outline" onClick={()=>contracts.refetch()}>إعادة المحاولة</Button></p>:contracts.isLoading?<p>جاري التحميل...</p>:related.length?related.map(c=><div key={c.id} className="border rounded p-2 text-sm flex flex-wrap justify-between gap-2"><ProfileLink onClick={()=>navigate(entityPath("/contracts","contractId",c.id))}>{c.contractNumber}</ProfileLink><ProfileLink onClick={()=>navigate(tenantPath("/tenants",c.tenantId))}>{c.tenantName}</ProfileLink><span>{c.startDate} — {c.endDate}</span></div>):<p>لا توجد عقود مرتبطة.</p>}
        </>:<p role="status">{isFetching?"جاري التحميل...":"الوحدة غير متاحة"}</p>}
      </EntityProfile>}
      {/* UX-01 pilot: keep the existing data fields and CRUD contract. */}
      <FormShell open={canWrite && (open)} onOpenChange={closeForm} title={editing !== null ? "تعديل وحدة" : "إضافة وحدة جديدة"}
        description="الحقول المميزة بنجمة (*) مطلوبة" size="small" submitLabel={editing !== null ? "حفظ التعديلات" : "إضافة"}
        pending={safe.pending} blocked={!!(safe.failure?.uncertain || safe.failure?.expired)} onSubmit={handleSave}
        error={safe.failure?.message || (Object.values(errors).some(Boolean) ? "راجع الحقول المحددة قبل الحفظ." : undefined)}>
        <FormGrid>
          <FormField id="qa-unit-number" label="رقم الوحدة *" error={errors["qa-unit-number"]}>
            <Input id="qa-unit-number" className={compactControl} value={form.unitNumber} aria-invalid={!!errors["qa-unit-number"]}
              aria-describedby={errors["qa-unit-number"] ? "qa-unit-number-error" : undefined}
              onChange={e => { setForm(f => ({ ...f, unitNumber: e.target.value })); clear("qa-unit-number"); }} />
          </FormField>
          <FormField id="qa-unit-floor" label="الطابق *" error={errors["qa-unit-floor"]}>
            <Input id="qa-unit-floor" className={compactControl} value={form.floor} aria-invalid={!!errors["qa-unit-floor"]}
              aria-describedby={errors["qa-unit-floor"] ? "qa-unit-floor-error" : undefined}
              onChange={e => { setForm(f => ({ ...f, floor: e.target.value })); clear("qa-unit-floor"); }} />
          </FormField>
        </FormGrid>
        <FormGrid>
          <FormField id="unit-type" label="النوع *">
            <Select value={form.type} onValueChange={type => setForm(f => ({ ...f, type }))}>
              <SelectTrigger id="unit-type" className={compactControl}><SelectValue /></SelectTrigger>
              <SelectContent>{Object.entries(typeLabels).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
            </Select>
          </FormField>
          <FormField id="unit-status" label="الحالة *">
            <Select value={form.status} onValueChange={status => setForm(f => ({ ...f, status }))}>
              <SelectTrigger id="unit-status" className={compactControl}><SelectValue /></SelectTrigger>
              <SelectContent>{Object.entries(statusLabels).map(([k, v]) => <SelectItem key={k} value={k}>{v.label}</SelectItem>)}</SelectContent>
            </Select>
          </FormField>
        </FormGrid>
        <FormField id="qa-unit-area" label="المساحة (م²) *" error={errors["qa-unit-area"]}>
          <Input id="qa-unit-area" inputMode="decimal" dir="ltr" value={form.area} className={compactControl}
            aria-invalid={!!errors["qa-unit-area"]} aria-describedby={errors["qa-unit-area"] ? "qa-unit-area-error" : undefined}
            onChange={e => { setForm(f => ({ ...f, area: e.target.value })); clear("qa-unit-area"); }} />
        </FormField>
        <FormDetails key={editing ?? "new"} title="الوصف والملاحظات">
          <FormField id="qa-unit-description" label="الوصف"><Input id="qa-unit-description" value={form.description}
            onChange={e => setForm(f => ({ ...f, description: e.target.value }))} className={compactControl} /></FormField>
        </FormDetails>
      </FormShell>

      {/* Delete Confirm */}
      <AlertDialog open={canWrite && (deleteId !== null)} onOpenChange={o => { if (!o) setDeleteId(null); }}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle>تأكيد الحذف</AlertDialogTitle>
            <AlertDialogDescription>يُسمح بحذف الوحدة فقط إذا لم تكن مرتبطة بعقد. لا يمكن التراجع عن الحذف.</AlertDialogDescription>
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
