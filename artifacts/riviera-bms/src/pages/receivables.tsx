import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { ChargeAdjustmentDialog } from "@/components/ChargeAdjustmentDialog";
import { TableReportOutput } from "@/components/TableReportOutput";
import { useMemo, useRef, useState } from "react";
import {
  useListRentCharges, useGenerateRentCharges, useCancelRentCharge,
  useListContracts, useListTenants,
} from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { usePersistedView } from "@/lib/usePersistedView";
import { invalidateFinancial } from "@/lib/invalidate";
import { useToast } from "@/hooks/use-toast";
import { Plus, Ban } from "lucide-react";
import { formatAmount, formatDate } from "@/lib/format";
import { useQueryClient } from "@tanstack/react-query";

const emptyGeneration = { tenantId: "", contractId: "", fromDate: "", upToDate: "" };
const statusLabel: Record<string, string> = { open: "مفتوح", settled: "مسدَّد", cancelled: "ملغى" };
const statusColor: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  open: "secondary", settled: "default", cancelled: "destructive",
};

export default function Receivables() {
  const { canWrite } = usePermissions();
  usePermissionEffect(() => { if (!canWrite) { setGenOpen(false); setCancelId(null); setAdjustCharge(null); } }, [canWrite]);
  const [view, setView] = usePersistedView("receivables", "filters", { tenantId: "all" });
  const tenantFilter = view.tenantId;
  const tenantIdNum = tenantFilter !== "all" ? Number(tenantFilter) : undefined;

  const { data: charges = [], isLoading, isError, isFetching } = useListRentCharges(tenantIdNum ? { tenantId: tenantIdNum } : undefined);
  const { data: tenants = [], isLoading: tenantsLoading, isFetching: tenantsFetching, isError: tenantsError } = useListTenants();
  const { data: contracts = [], isLoading: contractsLoading, isFetching: contractsFetching, isError: contractsError } = useListContracts();
  const selectionBlocked = tenantsLoading || tenantsFetching || tenantsError || contractsLoading || contractsFetching || contractsError;
  const generate = useGenerateRentCharges();
  const cancel = useCancelRentCharge();
  const { toast } = useToast();
  const qc = useQueryClient();

  const [genOpen, setGenOpen] = useState(false);
  const generationLock = useRef(false);
  const [genForm, setGenForm] = useState(emptyGeneration);
  const [adjustCharge,setAdjustCharge] = useState<any>(null);
  const [cancelId, setCancelId] = useState<number | null>(null);

  const contractList = contracts as any[];
  const eligibleTenants = (tenants as any[]).filter(t => contractList.some(c => c.tenantId === t.id));
  const availableContracts = contractList.filter(c => String(c.tenantId) === genForm.tenantId);
  const selectedContract = availableContracts.find(c => String(c.id) === genForm.contractId);
  const selectTenant = (id: string) => {
    const matching = contractList.filter(c => String(c.tenantId) === id);
    const only = matching.length === 1 ? matching[0] : null;
    setGenForm({ tenantId: id, contractId: only ? String(only.id) : "", fromDate: only?.startDate ?? "", upToDate: only?.endDate ?? "" });
  };
  const selectContract = (id: string) => {
    const c = availableContracts.find(item => String(item.id) === id);
    setGenForm(f => ({ ...f, contractId: c ? id : "", fromDate: c?.startDate ?? "", upToDate: c?.endDate ?? "" }));
  };
  const openGeneration = () => {
    selectTenant(tenantFilter === "all" ? "" : tenantFilter);
    setGenOpen(true);
  };
  const rangeValid = !!selectedContract && !!genForm.fromDate && !!genForm.upToDate &&
    genForm.fromDate >= selectedContract.startDate && genForm.upToDate <= selectedContract.endDate &&
    genForm.fromDate <= genForm.upToDate;

  const rows = charges as any[];
  const amountDue = useMemo(
    () => rows.filter((c) => c.status !== "cancelled").reduce((s, c) => s + (Number(c.amountILS) - Number(c.allocatedILS)), 0),
    [rows],
  );

  const handleGenerate = async () => {
    if (!canWrite) return;
    if (generationLock.current || selectionBlocked) return;
    if (!genForm.contractId) { toast({ title: "اختر عقداً", variant: "destructive" }); return; }
    if (!rangeValid) { toast({ title: "حدد نطاقاً صحيحاً ضمن مدة العقد", variant: "destructive" }); return; }
    generationLock.current = true;
    try {
      const created = await generate.mutateAsync({ data: { contractId: Number(genForm.contractId), fromDate: genForm.fromDate, upToDate: genForm.upToDate } });
      invalidateFinancial(qc);
      // Charge generation auto-settles any credit the tenant already had on
      // hand (a cash deposit or a cleared cheque with no charge yet to absorb
      // it) against the charges just created — surfaced here so a charge that
      // shows "مسدَّد" moments after being generated doesn't read as a bug.
      const settledFromCredit = (created as any[]).reduce((s, c) => s + Number(c.allocatedILS), 0);
      if (!created.length) {
        toast({ title: "لا استحقاقات جديدة ضمن النطاق المحدد" });
      } else if (settledFromCredit > 0.005) {
        toast({ title: `تم توليد ${created.length} استحقاق`, description: `تمت تسوية ${formatAmount(settledFromCredit)} منها تلقائياً من رصيد محصّل سابقاً لدى المستأجر` });
      } else {
        toast({ title: `تم توليد ${created.length} استحقاق` });
      }
      setGenOpen(false);
      setGenForm(emptyGeneration);
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
    finally { generationLock.current = false; }
  };

  const handleCancel = async () => {
    if (!canWrite) return;
    if (cancelId == null) return;
    try {
      await cancel.mutateAsync({ id: cancelId });
      invalidateFinancial(qc);
      toast({ title: "تم إلغاء الاستحقاق" });
    } catch (e: any) { toast({ title: "تعذّر الإلغاء", description: e.message, variant: "destructive" }); }
    finally { setCancelId(null); }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">الذمم والاستحقاقات</h1>
          <p className="text-muted-foreground text-sm">استحقاقات الإيجار وما هو مستحق على المستأجرين</p>
        </div>
        {!isLoading && !isError && !isFetching && <TableReportOutput title="الذمم والاستحقاقات" filename="receivables" context={tenantIdNum ? ((tenants as any[]).find(t=>t.id===tenantIdNum)?.name ?? "#"+tenantIdNum) : "كل المستأجرين"} headers={["المستأجر","الفترة","الاستحقاق","المبلغ (₪)","المسدَّد (₪)","المتبقّي (₪)","الحالة"]} rows={[...rows.map(c => [c.tenantName ?? "#"+c.tenantId,formatDate(c.periodStart)+" — "+formatDate(c.periodEnd),formatDate(c.dueDate),Number(c.amountILS),Number(c.allocatedILS),c.status==="cancelled"?0:Number(c.amountILS)-Number(c.allocatedILS),statusLabel[c.status]??c.status]),["إجمالي المستحق",null,null,null,null,amountDue,null]]} />}
        <PermissionButton onClick={openGeneration} disabled={selectionBlocked}>
          <Plus className="ms-1 h-4 w-4" /> توليد استحقاقات
        </PermissionButton>
      </div>

      <Card>
        <CardContent className="flex flex-wrap items-end gap-4 p-4">
          <div className="min-w-56">
            <Label>المستأجر</Label>
            <SearchableSelect
              className="mt-1"
              value={tenantFilter}
              onChange={(v) => setView({ tenantId: v })}
              options={[{ value: "all", label: "كل المستأجرين" }, ...(tenants as any[]).map((t) => ({ value: String(t.id), label: t.name }))]}
              placeholder="اختر مستأجراً"
            />
          </div>
          {tenantIdNum ? (
            <div className="ms-auto text-end">
              <div className="text-muted-foreground text-xs">إجمالي المستحق</div>
              <div className="text-xl font-bold">{formatAmount(amountDue)}</div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>المستأجر</TableHead>
                  <TableHead>الفترة</TableHead>
                  <TableHead>الاستحقاق</TableHead>
                  <TableHead>المبلغ</TableHead>
                  <TableHead>المسدَّد</TableHead>
                  <TableHead>المتبقّي</TableHead>
                  <TableHead>الحالة</TableHead>
                  <TableHead className="text-end">إجراءات</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow><TableCell colSpan={8} className="text-center text-muted-foreground py-8">جارٍ التحميل…</TableCell></TableRow>
                ) : rows.length === 0 ? (
                  <TableRow><TableCell colSpan={8} className="text-center text-muted-foreground py-8">لا استحقاقات — استخدم «توليد استحقاقات» لإنشائها من العقود</TableCell></TableRow>
                ) : rows.map((c) => {
                  const remaining = Number(c.amountILS) - Number(c.allocatedILS);
                  return (
                    <TableRow key={c.id}>
                      <TableCell>{c.tenantName ?? `#${c.tenantId}`}</TableCell>
                      <TableCell>{formatDate(c.periodStart)} — {formatDate(c.periodEnd)}</TableCell>
                      <TableCell>{formatDate(c.dueDate)}</TableCell>
                      <TableCell>{formatAmount(Number(c.amountILS))}</TableCell>
                      <TableCell>{formatAmount(Number(c.allocatedILS))}</TableCell>
                      <TableCell className="font-medium">{formatAmount(c.status === "cancelled" ? 0 : remaining)}</TableCell>
                      <TableCell><Badge variant={statusColor[c.status] ?? "secondary"}>{statusLabel[c.status] ?? c.status}</Badge></TableCell>
                      <TableCell className="text-end">
                        {c.status!=="cancelled" && canWrite && <PermissionButton variant="outline" size="sm" onClick={()=>setAdjustCharge(c)}>تعديل مالي</PermissionButton>}
                        {c.status !== "cancelled" && Number(c.allocatedILS) === 0 && !c.hasAdjustments && !(c.paymentInstallmentId != null && c.kind === "rent") ? (
                          <PermissionButton variant="ghost" size="sm" onClick={() => setCancelId(c.id)} aria-label="إلغاء">
                            <Ban className="h-4 w-4" />
                          </PermissionButton>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {canWrite&&adjustCharge&&<ChargeAdjustmentDialog key={adjustCharge.id} charge={adjustCharge} onClose={()=>setAdjustCharge(null)}/>}
      <Dialog open={canWrite && (genOpen)} onOpenChange={open=>{if(!generationLock.current)setGenOpen(open);}}>
        <DialogContent className="sm:max-w-[480px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>توليد استحقاقات الإيجار</DialogTitle></DialogHeader>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <div>
              <Label>المستأجر</Label>
              <SearchableSelect className="mt-1" value={genForm.tenantId} disabled={generate.isPending || selectionBlocked} onChange={selectTenant}
                options={eligibleTenants.map(t => ({ value: String(t.id), label: t.name }))}
                placeholder="اختر مستأجراً لديه عقد" />
            </div>
            <div>
              <Label>العقد</Label>
              <SearchableSelect className="mt-1" value={genForm.contractId} disabled={generate.isPending || selectionBlocked} onChange={selectContract}
                options={availableContracts.map(c => ({ value: String(c.id), label: `${c.contractNumber} — ${formatDate(c.startDate)} إلى ${formatDate(c.endDate)}` }))}
                placeholder="اختر عقداً" />
            </div>
            {selectedContract && <p className="text-xs text-muted-foreground">مدة العقد: {formatDate(selectedContract.startDate)} — {formatDate(selectedContract.endDate)}</p>}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <Label htmlFor="generation-from">من تاريخ</Label>
                <Input id="generation-from" type="date" dir="ltr" className="mt-1" value={genForm.fromDate}
                  min={selectedContract?.startDate} max={selectedContract?.endDate} disabled={!selectedContract || generate.isPending || selectionBlocked}
                  onChange={e => setGenForm(f => ({ ...f, fromDate: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="generation-to">حتى تاريخ</Label>
                <Input id="generation-to" type="date" dir="ltr" className="mt-1" value={genForm.upToDate}
                  min={selectedContract?.startDate} max={selectedContract?.endDate} disabled={!selectedContract || generate.isPending || selectionBlocked}
                  onChange={e => setGenForm(f => ({ ...f, upToDate: e.target.value }))} />
              </div>
            </div>
            <p className="text-muted-foreground text-xs">تُولَّد الدفعات التي يقع تاريخ استحقاقها ضمن النطاق المحدد، دون تغيير تقسيم العقد أو تكرار استحقاقات موجودة.</p>
            {selectedContract && !rangeValid && <p className="text-destructive text-xs">اختر تاريخين صحيحين ضمن مدة العقد وبترتيب زمني.</p>}
            {selectedContract && <Button type="button" variant="outline" size="sm" disabled={generate.isPending || selectionBlocked} onClick={() => selectContract(genForm.contractId)}>استعادة كامل مدة العقد</Button>}
          </div>
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <Button variant="outline" disabled={generate.isPending} onClick={() => setGenOpen(false)}>إلغاء</Button>
            <Button onClick={handleGenerate} disabled={generate.isPending || selectionBlocked || !rangeValid}>{generate.isPending ? "جارٍ التنفيذ…" : "توليد"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={canWrite && (cancelId != null)} onOpenChange={(o) => !o && setCancelId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>إلغاء الاستحقاق</AlertDialogTitle>
            <AlertDialogDescription>سيُوسم الاستحقاق كملغى ويُعكس قيده. لا يمكن إلغاؤه إذا كان مرتبطاً بتخصيصات أو تعديل مالي موثق أو جدول دفعات معتمد.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>تراجع</AlertDialogCancel>
            <AlertDialogAction onClick={handleCancel}>إلغاء الاستحقاق</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
