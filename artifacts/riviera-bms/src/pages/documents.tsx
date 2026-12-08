import { FileBox as PageIcon } from "lucide-react";
import { TenantContextBanner } from "@/components/TenantContextBanner";
import { useTenantContext, useTenantScopeGuard } from "@/lib/tenant-context";
import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { invalidateApiPaths } from "@/lib/invalidate";
import { openStoredDocument } from "@/lib/safe-document";
import { useMemo, useState, useRef } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { FilterBar } from "@/components/FilterBar";
import { usePersistedView } from "@/lib/usePersistedView";

import { useListDocuments, useCreateDocument, useDeleteDocument, useListTenants, useListContracts, useListUnits } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { Plus, Trash2, FileBox, FileText, Eye } from "lucide-react";
import { formatDate } from "@/lib/format";
import { useQueryClient } from "@tanstack/react-query";

const entityTypeLabels: Record<string, string> = { general: "عام", tenant: "مستأجر", contract: "عقد", unit: "وحدة" };
const emptyForm = { name: "", entityType: "general", entityId: "", fileType: "pdf", notes: "", fileUrl: "" };

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("فشل قراءة الملف"));
    reader.readAsDataURL(file);
  });
}

export default function Documents() {
  const contextId=useTenantContext();
  const validScope=useTenantScopeGuard(contextId);
  usePermissionEffect(()=>{setOpen(false);},[contextId]);
  const { canWrite } = usePermissions();
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); } }, [canWrite]);
  const { data: tenants = [] } = useListTenants();
  const { data: contracts = [] } = useListContracts();
  const { data: units = [] } = useListUnits();
  // Entity-type tab drives the query and persists on its own slot.
  const [entityTypeView, setEntityTypeView] = usePersistedView("documents", "entityType", { entityType: "all" });
  const entityTypeFilter = contextId!==null?"tenant":entityTypeView.entityType;
  const setEntityTypeFilter = (v: string) => setEntityTypeView({ entityType: v });
  const { data: docs = [], isLoading } = useListDocuments(contextId!==null?{entityType:"tenant",entityId:contextId}:entityTypeFilter !== "all" ? { entityType: entityTypeFilter } : undefined);
  const create = useCreateDocument();
  const del = useDeleteDocument();
  const { toast } = useToast();
  const qc = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ ...emptyForm });
  const [fileLabel, setFileLabel] = useState("");

  // Document center filters (V1.1 §10): search + file type + date + linked entity.
  const [view, setView, resetFilters] = usePersistedView("documents", "filters",
    { search: "", fileType: "all", from: "", to: "", entity: "all" });
  const { search: fSearch, fileType: fFileType, from: fFrom, to: fTo, entity: fEntity } = view;
  const filterEntityOptions =
    entityTypeFilter === "tenant" ? (tenants as any[]).map((t: any) => ({ value: String(t.id), label: t.name })) :
    entityTypeFilter === "contract" ? (contracts as any[]).map((c: any) => ({ value: String(c.id), label: c.contractNumber })) :
    entityTypeFilter === "unit" ? (units as any[]).map((u: any) => ({ value: String(u.id), label: u.unitNumber })) : [];
  const filteredDocs = useMemo(() => (docs as any[]).filter((d: any) => {
    if(contextId!==null)return d.entityType==="tenant"&&d.entityId===contextId;
    if (fSearch && !String(d.name ?? "").toLowerCase().includes(fSearch.toLowerCase()) && !String(d.notes ?? "").toLowerCase().includes(fSearch.toLowerCase())) return false;
    if (fFileType !== "all" && d.fileType !== fFileType) return false;
    const day = String(d.createdAt ?? "").slice(0, 10);
    if (fFrom && day < fFrom) return false;
    if (fTo && day > fTo) return false;
    if (fEntity !== "all" && String(d.entityId ?? "") !== fEntity) return false;
    return true;
  }), [docs, fSearch, fFileType, fFrom, fTo, fEntity, contextId]);

  const entityOptions =
    form.entityType === "tenant" ? (tenants as any[]) :
    form.entityType === "contract" ? (contracts as any[]) :
    form.entityType === "unit" ? (units as any[]) : [];
  const getEntityLabel = (e: any) =>
    form.entityType === "tenant" ? e.name :
    form.entityType === "contract" ? e.contractNumber : e.unitNumber;

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await readFileAsDataUrl(file);
      setForm(f => ({ ...f, fileUrl: dataUrl, fileType: file.name.split(".").pop()?.toLowerCase() || "other" }));
      setFileLabel(file.name);
    } catch {
      toast({ title: "خطأ", description: "فشل قراءة الملف", variant: "destructive" });
    }
  };

  const handleSave = async () => {
    if (!canWrite) return;
    if(!validScope(form.entityType==="tenant"?form.entityId:""))return;
    try {
      await create.mutateAsync({
        data: {
          name: form.name,
          entityType: form.entityType,
          entityId: form.entityId ? Number(form.entityId) : undefined,
          fileType: form.fileType,
          fileUrl: form.fileUrl || undefined,
          notes: form.notes || undefined,
        } as any
      });
      await invalidateApiPaths(qc, ["/api/documents", "/api/audit-log"]);
      toast({ title: "تم حفظ المستند" });
      setOpen(false);
      setForm({ ...emptyForm });
      setFileLabel("");
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (e: any) {
      toast({ title: "خطأ", description: e.message, variant: "destructive" });
    }
  };

  const handleDelete = async (id: number) => {
    if (!canWrite) return;
    if (!confirm("هل أنت متأكد من حذف هذا المستند؟")) return;
    try {
      await del.mutateAsync({ id });
      await invalidateApiPaths(qc, ["/api/documents", "/api/audit-log"]);
      toast({ title: "تم الحذف" });
    } catch (e: any) {
      toast({ title: "خطأ", description: e.message, variant: "destructive" });
    }
  };

  const handleView = (doc: any) => {
    if (!doc.fileUrl) return;
    if (!openStoredDocument(doc.fileUrl, doc.name)) toast({ title: "نوع الملف غير مدعوم أو غير آمن", variant: "destructive" });
  };

  if (isLoading) return <div className="p-8 text-center animate-pulse text-muted-foreground">جاري التحميل...</div>;

  return (
    <div className="space-y-6">
      {contextId!==null&&<TenantContextBanner tenantId={contextId} path="/documents"/>}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight"><PageIcon size={24} aria-hidden="true" />المستندات</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">إدارة الملفات والوثائق</p>
        </div>
        <PrintExportButton
          exportSpec={{ filename: "documents", headers: ["الاسم","النوع","المرتبط بـ","نوع الملف","التاريخ","ملاحظات"],
            getRows: () => filteredDocs.map((d: any) => [d.name, d.entityType, d.entityName ?? "", d.fileType, d.createdAt, d.notes ?? ""]) }}
        />
        <PermissionButton onClick={() => { setForm({ ...emptyForm, entityType:contextId!==null?"tenant":"general", entityId:contextId===null?"":String(contextId) }); setFileLabel(""); setOpen(true); }} className="flex items-center gap-2">
          <Plus size={16} />إضافة مستند
        </PermissionButton>
      </div>

      {contextId===null&&<><div className="flex gap-2 flex-wrap">
        {["all", ...Object.keys(entityTypeLabels)].map(t => (
          <Button key={t} variant={entityTypeFilter === t ? "default" : "outline"} size="sm" onClick={() => setEntityTypeFilter(t)}>
            {t === "all" ? "الكل" : entityTypeLabels[t]}
          </Button>
        ))}
        {entityTypeFilter !== "all" && entityTypeFilter !== "general" && (
          <div className="w-56">
            <Select value={fEntity} onValueChange={v => setView({ entity: v })}>
              <SelectTrigger className="h-9"><SelectValue placeholder="الكيان المرتبط" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">كل الكيانات</SelectItem>
                {filterEntityOptions.map((o: any) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>

      <FilterBar
        from={fFrom} to={fTo} onFrom={v => setView({ from: v })} onTo={v => setView({ to: v })} dateLabel="تاريخ الإضافة"
        search={fSearch} onSearch={v => setView({ search: v })} searchLabel="بحث بالاسم/الملاحظات"
        selects={[
          { key: "ftype", label: "نوع الملف", value: fFileType, onChange: v => setView({ fileType: v }),
            options: [{ value: "all", label: "الكل" }, ...["pdf","docx","jpg","png","xlsx","other"].map(t => ({ value: t, label: t.toUpperCase() }))] },
        ]}
        onReset={resetFilters}
        resultCount={filteredDocs.length}
      /></>}

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>الاسم</TableHead>
                <TableHead>النوع</TableHead>
                <TableHead>المرتبط بـ</TableHead>
                <TableHead className="rv-center">نوع الملف</TableHead>
                <TableHead className="rv-center">التاريخ</TableHead>
                <TableHead>ملاحظات</TableHead>
                <TableHead className="rv-center">إجراءات</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredDocs.map((d: any) => (
                <TableRow key={d.id}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <FileText size={14} className="text-muted-foreground" />{d.name}
                    </div>
                  </TableCell>
                  <TableCell><Badge variant="outline">{entityTypeLabels[d.entityType] ?? d.entityType}</Badge></TableCell>
                  <TableCell className="text-sm text-muted-foreground">{d.entityName ?? "-"}</TableCell>
                  <TableCell className="uppercase text-xs font-mono rv-center">{d.fileType}</TableCell>
                  <TableCell className="ltr-nums">{formatDate(d.createdAt)}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{d.notes ?? "-"}</TableCell>
                  <TableCell className="rv-center">
                    <div className="flex items-center justify-center gap-1">
                      {d.fileUrl && (
                        <Button size="icon" variant="ghost" onClick={() => handleView(d)} title="عرض الملف" aria-label="عرض الملف">
                          <Eye size={14} />
                        </Button>
                      )}
                      <PermissionButton size="icon" variant="ghost" className="text-destructive" title="حذف المستند" aria-label="حذف المستند" onClick={() => handleDelete(d.id)}>
                        <Trash2 size={14} />
                      </PermissionButton>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
              {filteredDocs.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">لا توجد مستندات</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={canWrite && (open)} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[560px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle><FileBox className="inline ml-2" size={18} />إضافة مستند</DialogTitle></DialogHeader>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <div><Label>اسم المستند *</Label><Input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="mt-1" /></div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <Label>نوع الكيان</Label>
                <Select disabled={contextId!==null} value={form.entityType} onValueChange={v => setForm(f => ({ ...f, entityType: v, entityId: "" }))}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>{Object.entries(entityTypeLabels).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div>
                <Label>نوع الملف *</Label>
                <Select value={form.fileType} onValueChange={v => setForm(f => ({ ...f, fileType: v }))}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>{["pdf","docx","jpg","png","xlsx","other"].map(t => <SelectItem key={t} value={t}>{t.toUpperCase()}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            </div>
            {form.entityType !== "general" && (
              <div>
                <Label>الكيان المرتبط</Label>
                <Select disabled={contextId!==null} value={form.entityId} onValueChange={v => setForm(f => ({ ...f, entityId: v }))}>
                  <SelectTrigger className="mt-1"><SelectValue placeholder="اختر..." /></SelectTrigger>
                  <SelectContent>{entityOptions.map((e: any) => <SelectItem key={e.id} value={String(e.id)}>{getEntityLabel(e)}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            )}
            <div>
              <Label>رفع ملف (اختياري)</Label>
              <div className="mt-1 flex items-center gap-2">
                <Input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.xlsx,.xls"
                  onChange={handleFileChange}
                  className="text-sm"
                />
              </div>
              {fileLabel && <p className="text-xs text-muted-foreground mt-1">تم اختيار: {fileLabel}</p>}
            </div>
            <div><Label>ملاحظات</Label><Input value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="mt-1" /></div>
          </div>
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <PermissionButton onClick={handleSave} disabled={create.isPending || !form.name}>{create.isPending ? "جارٍ التنفيذ…" : "إضافة"}</PermissionButton>
            <Button variant="outline" onClick={() => setOpen(false)}>إلغاء</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
