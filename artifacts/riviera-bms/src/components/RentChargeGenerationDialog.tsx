import { useState, useRef, useEffect } from "react";
import { useListTenants, useListContracts, useGenerateRentCharges } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { usePermissions } from "@/lib/permissions";
import { useToast } from "@/hooks/use-toast";
import { invalidateFinancial } from "@/lib/invalidate";
import { formatAmount, formatDate } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";

export function RentChargeGenerationDialog({initialTenantId,lockedTenantId,onClose}:{initialTenantId?:number;lockedTenantId?:number;onClose:()=>void}) {
  const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient();
  const {data:tenants=[],isLoading:tenantsLoading,isFetching:tenantsFetching,isError:tenantsError}=useListTenants();
  const {data:contracts=[],isLoading:contractsLoading,isFetching:contractsFetching,isError:contractsError}=useListContracts();
  const selectionBlocked=tenantsLoading||tenantsFetching||tenantsError||contractsLoading||contractsFetching||contractsError;
  const generate=useGenerateRentCharges(),generationLock=useRef(false);
  const [genForm,setGenForm]=useState({tenantId:String(lockedTenantId??initialTenantId??""),contractId:"",fromDate:"",upToDate:""});
  const initialized=useRef(false);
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
  const rangeValid = !!selectedContract && !!genForm.fromDate && !!genForm.upToDate &&
    genForm.fromDate >= selectedContract.startDate && genForm.upToDate <= selectedContract.endDate &&
    genForm.fromDate <= genForm.upToDate;


  useEffect(()=>{
    if(selectionBlocked||initialized.current)return;
    initialized.current=true;
    const id=lockedTenantId??initialTenantId;
    if(id)selectTenant(String(id));
  },[selectionBlocked,lockedTenantId,initialTenantId]);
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
      onClose();
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
    finally { generationLock.current = false; }
  };


  return <Dialog open={canWrite} onOpenChange={open=>{if(!open&&!generationLock.current)onClose();}}>
        <DialogContent className="sm:max-w-[480px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>توليد استحقاقات الإيجار</DialogTitle><DialogDescription>حدد العقد والنطاق الزمني قبل التوليد.</DialogDescription></DialogHeader>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <div>
              <Label>المستأجر</Label>
              <SearchableSelect className="mt-1" value={genForm.tenantId} disabled={!!lockedTenantId || generate.isPending || selectionBlocked} onChange={selectTenant}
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
            <Button variant="outline" disabled={generate.isPending} onClick={onClose}>إلغاء</Button>
            <Button onClick={handleGenerate} disabled={generate.isPending || selectionBlocked || !rangeValid}>{generate.isPending ? "جارٍ التنفيذ…" : "توليد"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>;
}
