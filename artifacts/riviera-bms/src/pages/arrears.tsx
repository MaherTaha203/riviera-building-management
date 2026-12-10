import {FinancialAction} from "@/components/FinancialOperations";
import { SourceLink } from "@/components/FinancialProfile";
import { useTenantContext } from "@/lib/tenant-context";
import { TenantContextBanner } from "@/components/TenantContextBanner";
import { FilterBar } from "@/components/FilterBar";
import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { useState } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { usePrint, fmtNum } from "@/lib/print";
import { ReportTable } from "@/lib/print/documents";
import type { ExportCell } from "@/lib/export";
import { useGetNotices, usePreviewLateFees, useApplyLateFees, useGetSettings } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { invalidateFinancial } from "@/lib/invalidate";
import { formatAmount, formatDate } from "@/lib/format";
import { BellRing, CalendarClock, AlertTriangle, Coins } from "lucide-react";

const money = (n: number) => <span className="ltr-nums">{formatAmount(Number(n || 0), "ILS")}</span>;

/** Arrears & collections dashboard: notices, overdue tenants, late-fee runner. */
export default function Arrears() {
  const { canWrite } = usePermissions();
  usePermissionEffect(() => { if (!canWrite) { setConfirmApply(false); } }, [canWrite]);
  const { data: notices, isLoading: noticesLoading, isFetching: noticesFetching, isError: noticesError } = useGetNotices();
  const { data: settings, isLoading: settingsLoading, isFetching: settingsFetching, isError: settingsError } = useGetSettings();
  const { data: preview, isLoading: previewLoading, isFetching: previewFetching, isError: previewError } = usePreviewLateFees();
  const apply = useApplyLateFees();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [confirmApply, setConfirmApply] = useState(false);

  const tenantId=useTenantContext();
  const [search,setSearch]=useState("");
  const matches=(...values:unknown[])=>values.some(v=>String(v??"").toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  const n = notices as any;
  const overdue=(n?.overdueTenants??[]).filter((t:any)=>(tenantId===null||t.tenantId===tenantId)&&matches(t.tenantName,t.tenantId));
  const expiring=(n?.expiringContracts??[]).filter((t:any)=>(tenantId===null||t.tenantId===tenantId)&&matches(t.tenantName,t.contractNumber,t.unitNumber));
  const s = settings as any;
  const pv = preview as any;
  const lateFeeOn = s?.lateFeeEnabled === "true";
  const print = usePrint();
  const groups: { label: string; filename: string; headers: string[]; rows: ExportCell[][] }[] = [
    { label: "المستأجرون المتأخرون", filename: "overdue-tenants", headers: ["المستأجر", "المتأخر (شيكل)", "إجمالي المستحق (شيكل)"], rows: overdue.map((t: any) => [t.tenantName ?? `#${t.tenantId}`, Number(t.overdueILS), Number(t.totalDueILS)]) },
    { label: "عقود تنتهي قريباً", filename: "arrears-expiring-contracts", headers: ["العقد", "المستأجر", "الوحدة", "ينتهي", "الأيام المتبقية"], rows: expiring.map((c: any) => [c.contractNumber, c.tenantName ?? `#${c.tenantId}`, c.unitNumber ?? `#${c.unitId}`, formatDate(c.endDate), Number(c.daysToExpiry)]) },
    { label: "رسوم التأخير المعلقة", filename: "pending-late-fees", headers: ["الاستحقاق", "الفترة", "المتبقي (شيكل)", "الرسم (شيكل)"], rows: (lateFeeOn ? pv?.candidates ?? [] : []).map((c: any) => [`#${c.sourceChargeId}`, formatDate(c.periodStart), Number(c.outstandingILS), Number(c.feeILS)]) },
  ];
  const reportBusy = !n || !s || !pv || noticesLoading || noticesFetching || noticesError || settingsLoading || settingsFetching || settingsError || previewLoading || previewFetching || previewError;

  const doApply = async () => {
    if (!canWrite||tenantId!==null||search.trim()||reportBusy) return;
    try {
      const res: any = await apply.mutateAsync({ data: {} });
      invalidateFinancial(qc);
      toast({ title: "تم تطبيق رسوم التأخير", description: `${res?.count ?? 0} رسم — ${formatAmount(Number(res?.totalFeeILS ?? 0), "ILS")}` });
    } catch (e: any) {
      toast({ title: "خطأ", description: e?.message, variant: "destructive" });
    } finally { setConfirmApply(false); }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight flex items-center gap-2"><BellRing size={26} /> المتابعة والتحصيل</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">تنبيهات العقود المنتهية والمستأجرين المتأخرين وإدارة رسوم التأخير</p>
        </div>
        <PrintExportButton disabled={reportBusy} prints={groups.map(group => ({ label: `طباعة ${group.label}`, onClick: () => print(<ReportTable rows={group.rows} columns={group.headers.map((label, index) => ({ label, render: (row: ExportCell[]) => typeof row[index] === "number" ? fmtNum(row[index]) : row[index] ?? "" }))}/>, { title: group.label }) }))} exportSpecs={groups.map(group => ({ label: group.label, filename: group.filename, headers: group.headers, getRows: () => group.rows }))}/>
      </div>

      {tenantId!==null&&<TenantContextBanner tenantId={tenantId} path="/arrears"/>}
      <FilterBar search={search} onSearch={setSearch} searchLabel="بحث في المستأجرين والعقود" onReset={()=>setSearch("")} resultCount={overdue.length+expiring.length}/>
      {/* KPI row */}
      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2 flex flex-row items-center justify-between space-y-0"><CardTitle className="text-sm font-medium">عقود تنتهي قريباً</CardTitle><CalendarClock className="h-4 w-4 text-amber-600" /></CardHeader>
          <CardContent><div className="text-2xl font-bold ltr-nums">{expiring.length}</div><p className="text-xs text-muted-foreground">خلال {n?.expiryHorizonDays ?? 60} يوماً</p></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2 flex flex-row items-center justify-between space-y-0"><CardTitle className="text-sm font-medium">مستأجرون متأخرون</CardTitle><AlertTriangle className="h-4 w-4 text-rose-600" /></CardHeader>
          <CardContent><div className="text-2xl font-bold ltr-nums">{overdue.length}</div><p className="text-xs text-muted-foreground">لديهم ذمم متأخرة</p></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2 flex flex-row items-center justify-between space-y-0"><CardTitle className="text-sm font-medium">رسوم تأخير معلّقة</CardTitle><Coins className="h-4 w-4 text-muted-foreground" /></CardHeader>
          <CardContent><div className="text-2xl font-bold ltr-nums">{formatAmount(Number(pv?.totalFeeILS ?? 0), "ILS")}</div><p className="text-xs text-muted-foreground">{pv?.count ?? 0} استحقاق مؤهّل</p></CardContent>
        </Card>
      </div>

      {/* Late-fee runner */}
      <Card>
        <details>
        <summary className="cursor-pointer px-4 py-3 font-medium text-sm">إدارة رسوم التأخير — إجراءات متقدمة</summary>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base flex items-center gap-2">رسوم التأخير {lateFeeOn ? <Badge variant="default">مفعّلة</Badge> : <Badge variant="secondary">معطّلة</Badge>}</CardTitle>
          <PermissionButton disabled={tenantId!==null||!!search.trim()||!lateFeeOn || (pv?.count ?? 0) === 0 || apply.isPending} onClick={() => setConfirmApply(true)}>تطبيق رسوم التأخير</PermissionButton>
        </CardHeader>
        <CardContent>
          <p className="text-xs text-muted-foreground mb-2">رسوم التأخير تشمل جميع المستأجرين؛ أزل البحث والسياق قبل التطبيق.</p>
          {!lateFeeOn ? (
            <p className="text-sm text-muted-foreground">فعّل سياسة رسوم التأخير من الإعدادات لتطبيقها على الاستحقاقات المتأخرة.</p>
          ) : (pv?.candidates ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">لا استحقاقات مؤهّلة لرسوم تأخير حالياً.</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader><TableRow><TableHead className="rv-center">الاستحقاق</TableHead><TableHead className="rv-center">الفترة</TableHead><TableHead className="rv-money">المتبقّي</TableHead><TableHead className="rv-money">الرسم</TableHead></TableRow></TableHeader>
                <TableBody>
                  {(pv.candidates as any[]).map((c) => (
                    <TableRow key={c.sourceChargeId}>
                      <TableCell className="ltr-nums"><SourceLink path="/receivables" idKey="chargeId" id={c.sourceChargeId}>#{c.sourceChargeId}</SourceLink></TableCell>
                      <TableCell className="ltr-nums">{formatDate(c.periodStart)}</TableCell>
                      <TableCell className="rv-money"><span className="ltr-nums">{money(c.outstandingILS)}</span></TableCell>
                      <TableCell className="font-medium rv-money"><span className="ltr-nums">{money(c.feeILS)}</span></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
        </details>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Overdue tenants */}
        <Card>
          <CardHeader><CardTitle className="text-base">المستأجرون المتأخرون</CardTitle></CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader><TableRow><TableHead>المستأجر</TableHead><TableHead className="rv-money">المتأخّر</TableHead><TableHead className="rv-money">إجمالي المستحق</TableHead></TableRow></TableHeader>
                <TableBody>
                  {overdue.length === 0 ? (
                    <TableRow><TableCell colSpan={3} className="text-center text-muted-foreground py-6">لا متأخرات</TableCell></TableRow>
                  ) : (overdue as any[]).map((t) => (
                    <TableRow key={t.tenantId}>
                      <TableCell className="font-medium"><div className="flex flex-wrap items-center gap-2"><SourceLink path="/tenants" idKey="tenantId" id={t.tenantId}>{t.tenantName ?? `#${t.tenantId}`}</SourceLink><FinancialAction disabled={noticesFetching||noticesError} operation={{kind:"receipt",context:{tenantId:t.tenantId,tenantName:t.tenantName,amount:Number(t.overdueILS)}}}>تسجيل قبض</FinancialAction></div></TableCell>
                      <TableCell className="text-rose-600 font-medium rv-money"><span className="ltr-nums">{money(t.overdueILS)}</span></TableCell>
                      <TableCell className="rv-money"><span className="ltr-nums">{money(t.totalDueILS)}</span></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>

        {/* Expiring contracts */}
        <Card>
          <CardHeader><CardTitle className="text-base">عقود تنتهي قريباً</CardTitle></CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader><TableRow><TableHead className="rv-center">العقد</TableHead><TableHead>المستأجر</TableHead><TableHead className="rv-center">الوحدة</TableHead><TableHead className="text-end">ينتهي</TableHead></TableRow></TableHeader>
                <TableBody>
                  {expiring.length === 0 ? (
                    <TableRow><TableCell colSpan={4} className="text-center text-muted-foreground py-6">لا عقود تنتهي قريباً</TableCell></TableRow>
                  ) : (expiring as any[]).map((c) => (
                    <TableRow key={c.contractId}>
                      <TableCell className="ltr-nums"><SourceLink path="/contracts" idKey="contractId" id={c.contractId}>{c.contractNumber}</SourceLink></TableCell>
                      <TableCell><SourceLink path="/tenants" idKey="tenantId" id={c.tenantId}>{c.tenantName ?? `#${c.tenantId}`}</SourceLink></TableCell>
                      <TableCell className="ltr-nums"><SourceLink path="/units" idKey="unitId" id={c.unitId}>{c.unitNumber ?? `#${c.unitId}`}</SourceLink></TableCell>
                      <TableCell className="text-end"><span className="ltr-nums">{formatDate(c.endDate)}</span> <Badge variant={c.daysToExpiry <= 30 ? "destructive" : "secondary"}>{c.daysToExpiry} يوم</Badge></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      </div>

      <AlertDialog open={canWrite && (confirmApply)} onOpenChange={setConfirmApply}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>تطبيق رسوم التأخير</AlertDialogTitle>
            <AlertDialogDescription>سيتم إنشاء {pv?.count ?? 0} رسم تأخير بإجمالي {formatAmount(Number(pv?.totalFeeILS ?? 0), "ILS")} وتسجيلها في دفتر الأستاذ. لا يمكن التراجع إلا بإلغاء كل رسم يدوياً.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>تراجع</AlertDialogCancel>
            <AlertDialogAction onClick={doApply}>تطبيق</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
