import { ContractBalancePanel, summarizeBalances } from "@/components/ContractBalancePanel";
import {FinancialAction} from "@/components/FinancialOperations";
import { Coins as PageIcon } from "lucide-react";
import { useLocation } from "wouter";
import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { ChargeAdjustmentDialog } from "@/components/ChargeAdjustmentDialog";
import { TenantCenter } from "@/components/TenantCenter";
import { RentChargeGenerationDialog } from "@/components/RentChargeGenerationDialog";
import { TenantContextBanner } from "@/components/TenantContextBanner";
import { useTenantContext, useEntityContext } from "@/lib/tenant-context";
import { TableReportOutput } from "@/components/TableReportOutput";
import { useMemo, useState } from "react";
import {
  useListRentCharges, useListTenants, useListContracts,
} from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { usePersistedView } from "@/lib/usePersistedView";
import { Plus } from "lucide-react";
import { formatAmount, formatDate } from "@/lib/format";

const statusLabel: Record<string, string> = { open: "مفتوح", settled: "مسدَّد", cancelled: "ملغى" };
const statusColor: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  open: "secondary", settled: "default", cancelled: "destructive",
};

export default function Receivables() {
  const { canWrite } = usePermissions();
  usePermissionEffect(() => { if (!canWrite) {setGenOpen(false);setAdjustId(null);} }, [canWrite]);
  const contextId=useTenantContext(),chargeId=useEntityContext("chargeId"),contractId=useEntityContext("contractId");
  const [,navigate]=useLocation();
  const [view, setView] = usePersistedView("receivables", "filters", { tenantId: "all" });
  const tenantFilter = contextId!==null?String(contextId):chargeId!==null||contractId!==null?"all":view.tenantId;
  const tenantIdNum = tenantFilter !== "all" ? Number(tenantFilter) : undefined;

  const { data: charges = [], isLoading, isError, isFetching } = useListRentCharges(tenantIdNum ? { tenantId: tenantIdNum } : undefined);
  const {data:tenants=[],isLoading:tenantsLoading,isError:tenantsError}=useListTenants();
  const [genOpen,setGenOpen]=useState(false);
  const [adjustId,setAdjustId]=useState<number|null>(null);
  const [center,setCenter]=useState<{tenantId:number;chargeId:number}|null>(null);
  const rows = (charges as any[]).filter(c=>contractId===null||c.contractId===contractId);
  const adjust=rows.find(c=>c.id===adjustId&&c.status!=="cancelled");
  usePermissionEffect(()=>{setAdjustId(null);},[tenantFilter,chargeId,contractId]);
  const linked=rows.find(c=>c.id===chargeId&&(contextId===null||c.tenantId===contextId));
  const current=chargeId!==null?(linked&&!isError?{tenantId:linked.tenantId,chargeId:linked.id}:null):center;
  const contractQuery=useListContracts();
  const scopedContracts=(contractQuery.data??[]).filter(c=>contractId!==null?c.id===contractId:chargeId!==null?c.id===linked?.contractId:c.status==="active"&&(!tenantIdNum||c.tenantId===tenantIdNum));
  const balance=summarizeBalances(scopedContracts);
  const amountDue = useMemo(
    () => rows.filter((c) => c.status !== "cancelled").reduce((s, c) => s + (Number(c.amountILS) - Number(c.allocatedILS)), 0),
    [rows],
  );

  return (
    <div className="space-y-6">
      {(chargeId!==null||contractId!==null)&&<div className="flex justify-between items-center text-sm border rounded p-2"><span>{contractId!==null?"استحقاقات العقد #"+contractId:"الاستحقاق #"+chargeId}</span><Button size="sm" variant="outline" onClick={()=>navigate("/receivables")}>عرض الكل</Button></div>}
      {chargeId!==null&&!linked&&!isFetching&&<p role="status">الاستحقاق غير متاح في هذا السياق.</p>}
      {contextId!==null&&<TenantContextBanner tenantId={contextId} path="/receivables"/>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold"><PageIcon size={24} aria-hidden="true" />الذمم والاستحقاقات</h1>
          <p className="text-muted-foreground text-sm">استحقاقات الإيجار وما هو مستحق على المستأجرين</p>
        </div>
        {!isLoading && !isError && !isFetching && <TableReportOutput title="الذمم والاستحقاقات" filename="receivables" context={contractId!==null?"العقد #"+contractId:tenantIdNum ? ((tenants as any[]).find(t=>t.id===tenantIdNum)?.name ?? "#"+tenantIdNum) : "كل المستأجرين"} headers={["المستأجر","الفترة","الاستحقاق","المبلغ (₪)","المسدَّد (₪)","المتبقّي (₪)","الحالة"]} rows={[...rows.map(c => [c.tenantName ?? "#"+c.tenantId,formatDate(c.periodStart)+" — "+formatDate(c.periodEnd),formatDate(c.dueDate),Number(c.amountILS),Number(c.allocatedILS),c.status==="cancelled"?0:Number(c.amountILS)-Number(c.allocatedILS),statusLabel[c.status]??c.status]),["متبقي الاستحقاقات الصادرة",null,null,null,null,amountDue,null],["المتبقي لنهاية العقد",null,null,null,null,contractQuery.isError||contractQuery.isFetching||!contractQuery.data?null:balance.remainingContractILS,null],["المتبقي لنهاية العام",null,null,null,null,contractQuery.isError||contractQuery.isFetching||!contractQuery.data?null:balance.remainingYearILS,null]]} />}
        <PermissionButton onClick={()=>setGenOpen(true)} disabled={tenantsLoading||tenantsError||chargeId!==null||contractId!==null}>
          <Plus className="ms-1 h-4 w-4" /> توليد استحقاقات
        </PermissionButton>
      </div>

      {!contractQuery.isError&&!contractQuery.isFetching&&contractQuery.data&&<ContractBalancePanel contracts={scopedContracts} scope={contractId!==null||chargeId!==null?"العقد المحدد":"العقود النشطة ضمن نطاق العرض"}/>}
      <Card>
        <CardContent className="flex flex-wrap items-end gap-4 p-4">
          <div className="min-w-56">
            <Label>المستأجر</Label>
            <SearchableSelect
              className="mt-1"
              value={tenantFilter}
              disabled={contextId!==null||chargeId!==null||contractId!==null}
              onChange={(v) => setView({ tenantId: v })}
              options={[{ value: "all", label: "كل المستأجرين" }, ...(tenants as any[]).map((t) => ({ value: String(t.id), label: t.name }))]}
              placeholder="اختر مستأجراً"
            />
          </div>
          {tenantIdNum ? (
            <div className="ms-auto text-end">
              <div className="text-muted-foreground text-xs">متبقي الاستحقاقات الصادرة</div>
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
                  <TableHead className="rv-center">الفترة</TableHead>
                  <TableHead className="rv-center">الاستحقاق</TableHead>
                  <TableHead className="rv-money">المبلغ</TableHead>
                  <TableHead className="rv-money">المسدَّد</TableHead>
                  <TableHead className="rv-money">المتبقّي</TableHead>
                  <TableHead className="rv-center">الحالة</TableHead>
                  <TableHead className="rv-center">الإجراءات</TableHead>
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
                      <TableCell><button type="button" className="text-primary hover:underline text-start" onClick={()=>setCenter({tenantId:c.tenantId,chargeId:c.id})}>{c.tenantName ?? `#${c.tenantId}`}</button></TableCell>
                      <TableCell className="rv-center">{formatDate(c.periodStart)} — {formatDate(c.periodEnd)}</TableCell>
                      <TableCell className="rv-center">{formatDate(c.dueDate)}</TableCell>
                      <TableCell className="rv-money"><span className="ltr-nums">{formatAmount(Number(c.amountILS))}</span></TableCell>
                      <TableCell className="rv-money"><span className="ltr-nums">{formatAmount(Number(c.allocatedILS))}</span></TableCell>
                      <TableCell className="font-medium rv-money"><span className="ltr-nums">{formatAmount(c.status === "cancelled" ? 0 : remaining)}</span></TableCell>
                      <TableCell className="rv-center"><Badge variant={statusColor[c.status] ?? "secondary"}>{statusLabel[c.status] ?? c.status}</Badge></TableCell>
                      <TableCell className="rv-center"><div className="flex flex-wrap justify-center gap-1">{canWrite&&c.status!=="cancelled"&&<><PermissionButton size="sm" variant="outline" disabled={isError||isFetching||!!current||genOpen} onClick={()=>setAdjustId(c.id)}>تعديل مالي</PermissionButton>{remaining>0&&<FinancialAction disabled={isError||isFetching||!!current||genOpen} operation={{kind:"receipt",context:{tenantId:c.tenantId,tenantName:c.tenantName??undefined,contractId:c.contractId??undefined,amount:remaining}}}>تسجيل قبض</FinancialAction>}</>}<FinancialAction disabled={isError||isFetching||!!current||genOpen} operation={{kind:"history",tenantId:c.tenantId,chargeId:c.id}}>سجل التعديلات</FinancialAction></div></TableCell>

                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {canWrite&&adjust&&!isError&&<ChargeAdjustmentDialog key={adjust.id} charge={{id:adjust.id,tenantName:adjust.tenantName,dueDate:adjust.dueDate,amountILS:Number(adjust.amountILS),allocatedILS:Number(adjust.allocatedILS)}} onClose={()=>setAdjustId(null)}/>}
      {canWrite&&genOpen&&<RentChargeGenerationDialog initialTenantId={tenantIdNum} lockedTenantId={contextId??undefined} onClose={()=>setGenOpen(false)}/>}
      {current&&!isError&&<TenantCenter key={current.tenantId+":"+current.chargeId} tenantId={current.tenantId} initialChargeId={current.chargeId} initialTab="charges" onClose={()=>{setCenter(null);if(chargeId!==null)navigate(contextId!==null?"/receivables?tenantId="+contextId:"/receivables");}}/>}
    </div>
  );
}
