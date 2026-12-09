import {FinancialAction} from "@/components/FinancialOperations";
import { ReportRange } from "@/components/ReportRange";
import { SourceLink, StatementSource } from "@/components/FinancialProfile";
import { TenantContextBanner } from "@/components/TenantContextBanner";
import { useTenantContext } from "@/lib/tenant-context";
import { useState } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { useListAccountStatements, useListTenants, useListContracts } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { ScrollText } from "lucide-react";
import { formatAmount, formatDate } from "@/lib/format";
import { usePrint, PrintButton } from "@/lib/print";
import { contractDisplay, paymentLabel } from "@/lib/contract-display";
import { AccountStatementDoc } from "@/lib/print/documents";

// Settle-on-clear redesign: a cheque-method entry posts zero debit/credit
// until its linked cheque actually clears — this badge explains why a row
// shows no amount yet and the balance stays open ("قيد التحصيل"/"قيد الصرف").
const chequeStatusBadge = (status: string, referenceType: string): { label: string; variant: "secondary" | "default" | "destructive" | "outline" } => {
  if (status === "cleared") return { label: "محصّل", variant: "default" };
  if (status === "bounced") return { label: "مرتجع", variant: "destructive" };
  if (status === "cancelled") return { label: "ملغى", variant: "outline" };
  return { label: referenceType === "payment_voucher" ? "قيد الصرف" : "قيد التحصيل", variant: "secondary" };
};

export default function AccountStatements() {
  const contextId=useTenantContext();
  const { data: tenants = [] } = useListTenants();
  const [tenantId, setTenantId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [searchParams, setQueryParams] = useState<any>({});
  const queryParams=contextId!==null?{...searchParams,tenantId:contextId}:searchParams;

  const { data: statement, isLoading, isError, isFetching } = useListAccountStatements(queryParams);

  const handleSearch = () => {
    const params: any = {};
    if (contextId===null&&tenantId) params.tenantId = Number(tenantId);
    if (from) params.from = from;
    if (to) params.to = to;
    setQueryParams(params);
  };

  const resetSearch=()=>{setTenantId("");setFrom("");setTo("");setQueryParams({});};
  const entries = (statement as any)?.entries ?? [];
  const { data: contracts = [], isLoading: contractsLoading, isError: contractsError, isFetching: contractsFetching } = useListContracts({ query: { enabled: !!queryParams.tenantId } } as any);
  const tenantContracts = (contracts as any[]).filter(c => c.tenantId === queryParams.tenantId &&
    (!queryParams.from || c.endDate >= queryParams.from) && (!queryParams.to || c.startDate <= queryParams.to));
  const print = usePrint();
  const isBuilding = !(statement as any)?.tenantName;

  // A tenant statement answers "what does he owe?" — debit is rent charged,
  // credit is paid, and a positive balance is a debt. The whole-building
  // statement answers "how much cash moved?", where a positive balance is a
  // surplus. The same number therefore means opposite things, so the server
  // states which basis it used rather than leaving the client to guess from
  // the sign — and a debt is never coloured as though it were money in hand.
  const isReceivable = (statement as any)?.basis === "receivable";
  const owes = isReceivable && Number((statement as any)?.closingBalance ?? 0) > 0.005;
  const balanceTone = (v: number): string =>
    isReceivable
      ? (v > 0.005 ? "text-rose-600" : "text-emerald-600")
      : (v >= 0 ? "text-emerald-600" : "text-rose-600");
  const printStatement = () => print(
    <AccountStatementDoc statement={statement} from={queryParams.from} to={queryParams.to} contracts={tenantContracts} />,
    { title: isBuilding ? "كشف حساب العمارة" : `كشف حساب: ${(statement as any).tenantName}` },
  );

  return (
    <div className="space-y-6">
      {contextId!==null&&<TenantContextBanner tenantId={contextId} path="/account-statements"/>}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight flex items-center gap-2"><ScrollText size={28} />كشف الحساب</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">عرض حركات الحساب لكل مستأجر</p>
        </div>
        {statement&&queryParams.tenantId&&<FinancialAction disabled={isFetching||isError} operation={{kind:"receipt",context:{tenantId:Number(queryParams.tenantId),tenantName:(statement as any).tenantName}}}>تسجيل قبض</FinancialAction>}
        {statement && <PrintExportButton disabled={isLoading || isFetching || isError || (!!queryParams.tenantId && (contractsLoading || contractsFetching || contractsError))}
          prints={[{ label: "طباعة الكشف", onClick: printStatement }]}
          exportSpec={{ filename: "account-statement", headers: ["التاريخ","البيان",isReceivable ? "مدين (استحقاق)" : "مدين",isReceivable ? "دائن (سداد أو خصم)" : "دائن",isReceivable ? "الرصيد المستحق" : "الرصيد"],
            getRows: () => [[null, "الرصيد الافتتاحي", null, null, Number(statement.openingBalance)], ...entries.map((e: any) => [e.date, e.description, Number(e.debit), Number(e.credit), Number(e.balance)]), [null, "الإجماليات والرصيد الختامي", Number(statement.totalDebit), Number(statement.totalCredit), Number(statement.closingBalance)], ["الفترة", `${queryParams.from || "البداية"} — ${queryParams.to || "النهاية"}`], ["الحساب", statement.tenantName || "حساب العمارة"]] }}
        />}
      </div>

      <Card>
        <CardHeader><CardTitle className="text-base">فلاتر البحث</CardTitle></CardHeader>
        <CardContent>
          <ReportRange prefix="account-statements" from={from} to={to} onFrom={setFrom} onTo={setTo} onApply={handleSearch} onReset={resetSearch} applyLabel="بحث">            <div>
              <Label>المستأجر</Label>
              <Select disabled={contextId!==null} value={contextId!==null?String(contextId):tenantId || "__none__"} onValueChange={v => setTenantId(v === "__none__" ? "" : v)}>
                <SelectTrigger className="mt-1"><SelectValue placeholder="الكل" /></SelectTrigger>
                <SelectContent><SelectItem value="__none__">الكل</SelectItem>{(tenants as any[]).map((t: any) => <SelectItem key={t.id} value={String(t.id)}>{t.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
</ReportRange>
          <p className="text-xs text-muted-foreground mt-2">الفترة المعروضة: {queryParams.from||"البداية"} — {queryParams.to||"النهاية"}</p>
        </CardContent>
      </Card>

      {isError && <p role="alert">تعذّر تحميل كشف الحساب. تحقق من الفترة المحددة وأعد المحاولة.</p>}
      {statement && (
        <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
          <Card className="bg-rose-50 dark:bg-rose-950/20 border-rose-100 dark:border-rose-900/30">
            <CardContent className="pt-4"><p className="text-sm text-muted-foreground">{isReceivable ? "إجمالي المستحقات" : "إجمالي المدفوعات"}</p>
              <p className="text-xl font-bold text-rose-600 ltr-nums">{formatAmount(Number((statement as any).totalDebit), "ILS")}</p></CardContent>
          </Card>
          <Card className="bg-emerald-50 dark:bg-emerald-950/20 border-emerald-100 dark:border-emerald-900/30">
            <CardContent className="pt-4"><p className="text-sm text-muted-foreground">{isReceivable ? "إجمالي السداد والخصومات" : "إجمالي المقبوضات"}</p>
              <p className="text-xl font-bold text-emerald-600 ltr-nums">{formatAmount(Number((statement as any).totalCredit), "ILS")}</p>{isReceivable&&<p className="text-xs text-muted-foreground">سداد: {formatAmount(entries.filter((e:any)=>e.referenceType==="receipt_voucher").reduce((n:number,e:any)=>n+Number(e.credit),0),"ILS")} · خصم: {formatAmount(entries.filter((e:any)=>e.referenceType==="charge_adjustment").reduce((n:number,e:any)=>n+Number(e.credit),0),"ILS")}</p>}</CardContent>
          </Card>
          <Card>
            <CardContent className="pt-4"><p className="text-sm text-muted-foreground">الرصيد الافتتاحي</p>
              <p className={`text-xl font-bold ltr-nums ${balanceTone(Number((statement as any).openingBalance))}`}>{formatAmount(Number((statement as any).openingBalance), "ILS")}</p></CardContent>
          </Card>
          <Card>
            <CardContent className="pt-4"><p className="text-sm text-muted-foreground">{isReceivable ? (owes ? "المستحق على المستأجر" : "الرصيد لصالح المستأجر") : "الرصيد الختامي"}</p>
              <p className={`text-xl font-bold ltr-nums ${balanceTone(Number((statement as any).closingBalance))}`}>{formatAmount(Math.abs(Number((statement as any).closingBalance)), "ILS")}</p></CardContent>
          </Card>
        </div>
      )}

      {statement && !isBuilding && <Card>
        <CardHeader><CardTitle className="text-base">العقود — بيانات تعاقدية</CardTitle></CardHeader>
        <CardContent className="p-0">
          {contractsLoading || contractsError ? <p className="p-4 text-muted-foreground">{contractsError ? "تعذر تحميل العقود" : "جاري تحميل العقود..."}</p> :
          <Table><TableHeader><TableRow>{["العقد","الوحدة","الدورية","الدفعة (₪)","العدد","المعادل السنوي (₪)","إجمالي العقد (₪)"].map(h => <TableHead key={h} className={["الدفعة (₪)","المعادل السنوي (₪)","إجمالي العقد (₪)"].includes(h)?"rv-money":h==="العقد"||h==="الوحدة"||h==="العدد"?"rv-center":undefined}>{h}</TableHead>)}</TableRow></TableHeader>
          <TableBody>{tenantContracts.map(c => <TableRow key={c.id}>
            <TableCell className="rv-center"><SourceLink path="/contracts" idKey="contractId" id={c.id}>{c.contractNumber}</SourceLink></TableCell><TableCell className="rv-center"><SourceLink path="/units" idKey="unitId" id={c.unitId}>{c.unitNumber}</SourceLink></TableCell><TableCell>{contractDisplay(c).frequency}</TableCell>
            <TableCell className="rv-money"><span className="ltr-nums">{paymentLabel(c, n => formatAmount(n, "ILS"))}</span></TableCell><TableCell className="rv-center">{contractDisplay(c).count ?? "—"}</TableCell>
            <TableCell className="rv-money"><span className="ltr-nums">{contractDisplay(c).annual == null ? "—" : formatAmount(contractDisplay(c).annual!, "ILS")}</span></TableCell>
            <TableCell className="rv-money"><span className="ltr-nums">{contractDisplay(c).total == null ? "—" : formatAmount(contractDisplay(c).total!, "ILS")}</span>{c.netContractTotalILS!=null&&<div className="text-xs text-muted-foreground">الصافي: <span className="ltr-nums">{formatAmount(c.netContractTotalILS,"ILS")}</span></div>}</TableCell>
          </TableRow>)}{tenantContracts.length === 0 && <TableRow><TableCell colSpan={7} className="text-center p-4">لا توجد عقود في الفترة</TableCell></TableRow>}</TableBody></Table>}
        </CardContent>
      </Card>}
      {statement && (
        <Card>
          <CardHeader><CardTitle>{(statement as any).tenantName ? `كشف حساب: ${(statement as any).tenantName}` : "كشف الحساب"}</CardTitle></CardHeader>
          <CardContent className="p-0">
            {isLoading ? <div className="p-8 text-center animate-pulse text-muted-foreground">جاري التحميل...</div> : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="rv-center">#</TableHead>
                    <TableHead className="rv-center">التاريخ</TableHead>
                    <TableHead>البيان</TableHead>
                    <TableHead className="rv-money">{isReceivable ? "مدين (استحقاق)" : "مدين"}</TableHead>
                    <TableHead className="rv-money">{isReceivable ? "دائن (سداد أو خصم)" : "دائن"}</TableHead>
                    <TableHead className="rv-money">{isReceivable ? "الرصيد المستحق" : "الرصيد"}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((e: any) => (
                    <TableRow key={e.id}>
                      <TableCell className="ltr-nums text-muted-foreground">{e.id}</TableCell>
                      <TableCell className="ltr-nums">{formatDate(e.date)}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-2">
                          <StatementSource entry={e}>{e.description}</StatementSource>{queryParams.tenantId&&e.referenceType==="rent_charge"&&<FinancialAction disabled={isFetching||isError} operation={{kind:"adjust",tenantId:Number(queryParams.tenantId),chargeId:e.referenceId}}>تعديل مالي</FinancialAction>}
                          {e.chequeStatus != null && (() => {
                            const b = chequeStatusBadge(e.chequeStatus, e.referenceType);
                            return <Badge variant={b.variant}>{b.label}</Badge>;
                          })()}
                        </div>
                      </TableCell>
                      <TableCell className="text-rose-600 rv-money"><span className="ltr-nums">{e.debit > 0 ? formatAmount(e.debit, "ILS") : "—"}</span></TableCell>
                      <TableCell className="text-emerald-600 rv-money"><span className="ltr-nums">{e.credit > 0 ? formatAmount(e.credit, "ILS") : "—"}</span></TableCell>
                      <TableCell className={`font-bold rv-money ${balanceTone(e.balance)}`}><span className="ltr-nums">{formatAmount(e.balance, "ILS")}</span></TableCell>
                    </TableRow>
                  ))}
                  {entries.length === 0 && <TableRow><TableCell colSpan={6} className="text-center py-8 text-muted-foreground">لا توجد حركات</TableCell></TableRow>}
                </TableBody>
                <TableFooter><TableRow>
                  <TableCell colSpan={3}>الإجماليات والرصيد الختامي</TableCell>
                  <TableCell className="rv-money text-rose-600"><span className="ltr-nums">{formatAmount(Number(statement.totalDebit), "ILS")}</span></TableCell>
                  <TableCell className="rv-money text-emerald-600"><span className="ltr-nums">{formatAmount(Number(statement.totalCredit), "ILS")}</span></TableCell>
                  <TableCell className={`rv-money font-bold ${balanceTone(Number(statement.closingBalance))}`}><span className="ltr-nums">{formatAmount(Number(statement.closingBalance), "ILS")}</span></TableCell>
                </TableRow></TableFooter>
              </Table>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
