import { LayoutDashboard as PageIcon } from "lucide-react";
import { useGetDashboardSummary, useGetDashboardRecentActivity, useGetDashboardLatestReceipts } from "@workspace/api-client-react";
import { useEffect, type ReactNode } from "react";
import { useLocation } from "wouter";
import { pmark, pmarkInteractive } from "@/lib/perf";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { formatAmount, formatDate } from "@/lib/format";
import { Building2, Users, FileText, Activity, AlertTriangle, AlertCircle, RefreshCw, Wallet } from "lucide-react";
import { useNotices } from "@/components/layout/HeaderBar";

// Approved dashboard design — Concept 4 "خط السيولة":
// navy liquidity hero (cash / banks / pending cheques / monthly net) with a
// gold edge, then KPIs + month flow + latest receipts, and a permanent
// "يتطلب انتباهك" attention rail. Same data, same endpoints — UI only.
//
// Phase 1 (perceived performance): shell-first rendering. The full layout —
// hero frame, card frames, headers, static labels — paints immediately on
// mount; only the data-bound numbers show a subtle skeleton until their query
// resolves. No full-page blocker. Client-only; no data/endpoint change.

const methodLabels: Record<string, string> = { cash: "نقدي", cheque: "شيك", bank_transfer: "حوالة بنكية", other: "أخرى" };

// Settle-on-clear: a cheque's amount isn't actually received until it
// clears — this badge keeps "أحدث سندات القبض" from reading as money in
// hand for one that's still pending collection.
const chequeStatusLabels: Record<string, string> = { pending: "قيد التحصيل", deposited: "قيد التحصيل", cleared: "محصّل", bounced: "مرتجع", cancelled: "ملغى" };
const chequeStatusColors: Record<string, "default" | "secondary" | "destructive" | "outline"> = { pending: "secondary", deposited: "secondary", cleared: "default", bounced: "destructive", cancelled: "outline" };

// Subtle skeleton placeholder (opacity pulse, not a sweeping shimmer). `light`
// tunes contrast for the navy hero vs. the white cards.
function Sk({ className = "", light = false }: { className?: string; light?: boolean }) {
  return <span aria-hidden="true" className={`inline-block rounded-md animate-pulse align-middle ${light ? "bg-white/15" : "bg-foreground/10"} ${className}`} />;
}

export default function Dashboard() {
  // Every query's failure is tracked, not just its data. A financial figure
  // that failed to load must never be indistinguishable from one that is still
  // loading (an endless skeleton) or from a real zero — the whole dashboard
  // silently showed skeletons for an hour when /dashboard/summary started
  // returning 500, because `!!summary` cannot tell those three states apart.
  const { data: summary, isError: summaryFailed, isFetching: summaryFetching, refetch: refetchSummary } = useGetDashboardSummary();
  const { data: activities, isLoading: isLoadingActivities, isError: activitiesFailed } = useGetDashboardRecentActivity();
  // Phase 3 — lightweight top-5 endpoint (~1KB) instead of the full ~620KB list.
  const { data: latestData = [], isLoading: isLoadingReceipts, isError: receiptsFailed, refetch: refetchReceipts } = useGetDashboardLatestReceipts();
  const { notices, failed: noticesFailed } = useNotices();
  const [, navigate] = useLocation();

  // Diagnostics marks (no-op unless the diag flag is on). Pure observation —
  // these read existing state only; they do not alter dashboard behaviour.
  useEffect(() => { pmark("dash:mounted"); }, []);
  useEffect(() => { if (summary) pmark("dash:kpis"); }, [summary]);
  useEffect(() => { if (!isLoadingReceipts) pmark("dash:charts"); }, [isLoadingReceipts]);
  useEffect(() => { if (!isLoadingActivities) pmark("dash:activity"); }, [isLoadingActivities]);
  useEffect(() => {
    if (summary && !isLoadingReceipts && !isLoadingActivities) pmarkInteractive();
  }, [summary, isLoadingReceipts, isLoadingActivities]);

  // Shell-first: never blank the whole page. `ready` gates only the numbers.
  const ready = !!summary;
  const s = (summary ?? {}) as any;

  /**
   * One figure slot, with the three states kept distinct:
   *   loaded  → the real value
   *   failed  → a dash; never a zero, which would read as a true balance
   *   loading → the skeleton, and only while the request is genuinely in flight
   */
  const slot = (value: ReactNode, skeleton: ReactNode): ReactNode =>
    ready ? value : summaryFailed ? <span className="opacity-40 select-none" title="تعذّر التحميل">—</span> : skeleton;
  const monthlyNet = Number(s.monthlyReceiptsILS) - Number(s.monthlyPaymentsILS);
  const totalFlow = Number(s.monthlyReceiptsILS) + Number(s.monthlyPaymentsILS);
  const netPct = totalFlow > 0 ? Math.max(4, Math.round((Number(s.monthlyReceiptsILS) / totalFlow) * 100)) : 0;
  const occPct = s.totalUnits > 0 ? Math.round((s.occupiedUnits / s.totalUnits) * 100) : 0;
  const monthLabel = new Date().toLocaleDateString("ar", { month: "long", year: "numeric" });
  const latestReceipts = latestData as any[];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-extrabold tracking-tight"><PageIcon size={24} aria-hidden="true" />لوحة التحكم</h1>
        <p className="text-muted-foreground mt-1 text-[12.5px]">خط السيولة أولاً — ثم ما يتطلب انتباهك</p>
      </div>

      {/* A failed financial request is stated outright. It is never left as a
          spinning skeleton and never flattened into zeros, because a zero cash
          balance and an unreachable server mean very different things to
          whoever is about to act on this screen. */}
      {summaryFailed && (
        <div role="alert" className="rounded-[14px] border border-destructive/30 bg-destructive/5 px-4 py-3 flex items-start gap-3">
          <AlertCircle size={18} className="text-destructive mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-extrabold text-destructive">تعذّر تحميل المؤشرات المالية</div>
            <div className="text-[11.5px] text-muted-foreground mt-0.5">
              الأرقام أدناه غير متوفّرة حالياً — وما تراه ليس رصيداً صفرياً. تحقّق من اتصالك، فإن تكرّر الخطأ فالمشكلة في الخادم.
            </div>
          </div>
          <button
            onClick={() => void refetchSummary()}
            disabled={summaryFetching}
            className="shrink-0 inline-flex items-center gap-1.5 rounded-md border border-destructive/30 px-2.5 py-1.5 text-[11.5px] font-bold text-destructive disabled:opacity-50"
          >
            <RefreshCw size={13} className={summaryFetching ? "animate-spin" : ""} />
            {summaryFetching ? "جارٍ المحاولة…" : "إعادة المحاولة"}
          </button>
        </div>
      )}

      {/* ── Liquidity hero (glossy black, mint edge) ── */}
      <div className="relative overflow-hidden rounded-[14px] rv-bar ring-1 ring-white/5 text-white shadow-lg grid grid-cols-2 lg:grid-cols-[1.2fr_1fr_1fr_1.1fr] py-[22px] px-2 lg:px-[26px]">
        <span className="absolute inset-y-0 right-0 w-1 bg-secondary" aria-hidden="true" />
        <div className="px-4 lg:px-[22px] lg:border-l border-white/12">
          <div className="text-[10.5px] font-bold text-white/55 mb-1.5">رصيد الصندوق</div>
          <div className="text-[24px] font-semibold text-secondary ltr-nums text-left">{slot(formatAmount(Number(s.cashBalanceILS), "ILS"), <Sk light className="h-6 w-28" />)}</div>
          <div className="text-[10.5px] text-white/50 mt-1">الرصيد النقدي المتوفر</div>
        </div>
        <div className="px-4 lg:px-[22px] lg:border-l border-white/12">
          <div className="text-[10.5px] font-bold text-white/55 mb-1.5">الحسابات البنكية</div>
          <div className="text-[24px] font-semibold ltr-nums text-left">{slot(formatAmount(Number(s.totalBankBalanceILS), "ILS"), <Sk light className="h-6 w-28" />)}</div>
          <div className="text-[10.5px] text-white/50 mt-1">إجمالي الأرصدة</div>
        </div>
        <div className="px-4 lg:px-[22px] lg:border-l border-white/12 mt-4 lg:mt-0">
          <div className="text-[10.5px] font-bold text-white/55 mb-1.5">إجمالي الشيكات غير المحصّلة / غير المصروفة</div>
          <div className="text-[24px] font-semibold ltr-nums text-left">{slot(s.pendingChequesTotalILS == null ? "—" : formatAmount(s.pendingChequesTotalILS, "ILS"), <Sk light className="h-6 w-28" />)}</div>
          <div className="text-[10.5px] text-white/70 mt-1">{slot(<>{s.pendingCheques ?? "—"} شيك قيد التسوية</>, <Sk light className="h-3 w-20" />)}</div>
          <div className="text-[10.5px] text-white/70 mt-1">{slot(<>واردة: <span className="ltr-nums">{s.pendingIncomingChequesILS == null ? "—" : formatAmount(s.pendingIncomingChequesILS, "ILS")}</span></>, <Sk light className="h-3 w-24" />)}</div>
          <div className="text-[10.5px] text-white/70 mt-1">{slot(<>صادرة: <span className="ltr-nums">{s.pendingOutgoingChequesILS == null ? "—" : formatAmount(s.pendingOutgoingChequesILS, "ILS")}</span></>, <Sk light className="h-3 w-24" />)}</div>
        </div>
        <div className="px-4 lg:px-[22px] mt-4 lg:mt-0">
          <div className="text-[10.5px] font-bold text-white/55 mb-1.5">صافي حركة الشهر — {monthLabel}</div>
          <div className="text-[24px] font-semibold text-secondary ltr-nums text-left">{slot(formatAmount(monthlyNet, "ILS"), <Sk light className="h-6 w-28" />)}</div>
          <div className="mt-2 h-[5px] rounded-[3px] bg-white/15 overflow-hidden flex">
            <div className="bg-secondary rounded-[3px]" style={{ width: ready ? `${netPct}%` : "0%" }} />
          </div>
          <div className="text-[10.5px] text-white/50 mt-1.5">
            {slot(
              <>مقبوضات <span className="ltr-nums">{formatAmount(Number(s.monthlyReceiptsILS), "ILS")}</span> · مصروفات <span className="ltr-nums">{formatAmount(Number(s.monthlyPaymentsILS), "ILS")}</span></>,
              <Sk light className="h-3 w-40" />)}
          </div>
        </div>
      </div>

      {/* ── Body: main column + attention rail ── */}
      <div className="grid grid-cols-1 xl:grid-cols-[1fr_320px] gap-5 items-start">
        <div className="space-y-5 min-w-0">
          {/* KPI row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* Receivables. What tenants owe is the number this screen exists
                to answer, and it was the one figure missing: the dashboard
                reported cash, banks, cheques and the month's collections, so a
                building owed 161,000 looked settled. Sourced from the aging
                report, the same as the arrears page it links to. */}
            <Card>
              <CardContent className="pt-3.5 pb-3.5 px-4">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground mb-2"><Wallet size={14} />المستحقات على المستأجرين</div>
                <div className="text-[23px] font-semibold ltr-nums text-left tracking-tight">{slot(formatAmount(Number(s.totalReceivableILS ?? 0), "ILS"), <Sk className="h-6 w-24" />)}</div>
                <div className="text-[11px] text-muted-foreground mt-2">
                  {slot(
                    <>
                      <span className={`font-medium ltr-nums ${Number(s.overdueReceivableILS ?? 0) > 0.005 ? "text-rose-600" : "text-emerald-600"}`}>
                        {formatAmount(Number(s.overdueReceivableILS ?? 0), "ILS")}
                      </span> متأخرة
                      {Number(s.unaccruedRentILS ?? 0) > 0.005 && (
                        <> · <span className="text-amber-600 font-medium ltr-nums">{formatAmount(Number(s.unaccruedRentILS), "ILS")}</span> بلا استحقاقات</>
                      )}
                      {/* Over-accrual is inside the headline figure above and
                          inflates it, so it is shown in the same place rather
                          than left to be discovered on a tenant's statement. */}
                      {Number((s as any).overAccruedRentILS ?? 0) > 0.005 && (
                        <> · <span className="text-rose-600 font-medium ltr-nums">{formatAmount(Number((s as any).overAccruedRentILS), "ILS")}</span> تحميل زائد</>
                      )}
                    </>,
                    <Sk className="h-3 w-32" />)}
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="pt-3.5 pb-3.5 px-4">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground mb-2"><Building2 size={14} />الإشغال</div>
                <div className="text-[23px] font-semibold ltr-nums text-left tracking-tight">{slot(<>{s.occupiedUnits} / {s.totalUnits}</>, <Sk className="h-6 w-20" />)}</div>
                <div className="mt-2.5 h-1.5 rounded-[3px] bg-muted overflow-hidden">
                  <div className="h-full bg-primary rounded-[3px]" style={{ width: ready ? `${occPct}%` : "0%" }} />
                </div>
                <div className="text-[11px] text-muted-foreground mt-2">
                  {slot(
                    <><span className="text-emerald-600 font-medium ltr-nums">{s.vacantUnits}</span> وحدات شاغرة · <span className="ltr-nums">{occPct}٪</span> إشغال</>,
                    <Sk className="h-3 w-32" />)}
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="pt-3.5 pb-3.5 px-4">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground mb-2"><Users size={14} />المستأجرين</div>
                <div className="text-[23px] font-semibold ltr-nums text-left tracking-tight">{slot(s.totalTenants, <Sk className="h-6 w-12" />)}</div>
                <div className="text-[11px] text-muted-foreground mt-2">إجمالي المستأجرين</div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="pt-3.5 pb-3.5 px-4">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground mb-2"><FileText size={14} />إجمالي قيمة العقود النشطة</div>
                <div className="text-[23px] font-semibold ltr-nums text-left tracking-tight">{slot(s.activeContractTotalILS == null ? "—" : formatAmount(s.activeContractTotalILS, "ILS"), <Sk className="h-6 w-24" />)}</div>
                <div className="text-[11px] text-muted-foreground mt-2">القيمة الأصلية لكامل المدة — دون خصم المدفوعات</div>
                {s.activeContractNetTotalILS!=null && <div className="text-xs mt-2 font-medium">الصافي بعد التعديلات: {formatAmount(s.activeContractNetTotalILS,"ILS")}</div>}
                <div className="text-[11px] text-muted-foreground mt-1">
                  {slot(
                    <><span className="font-medium ltr-nums">{s.activeContracts ?? "—"}</span> عقد نشط · <span className="text-amber-600 font-medium ltr-nums">{s.expiringContractsSoon || 0}</span> تنتهي خلال 30 يوماً</>,
                    <Sk className="h-3 w-28" />)}
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Month flow */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 border-b py-3.5 px-5">
              <CardTitle className="text-[13.5px] font-extrabold">حركة الشهر الحالي</CardTitle>
              <span className="text-[11px] text-muted-foreground">{monthLabel}</span>
            </CardHeader>
            <CardContent className="p-0">
              <div className="grid grid-cols-3 text-center py-3.5 px-5">
                <div className="border-l px-2">
                  <div className="text-[10.5px] text-muted-foreground font-bold mb-1">المقبوضات</div>
                  <div className="text-base font-semibold text-emerald-600 ltr-nums">{slot(formatAmount(Number(s.monthlyReceiptsILS), "ILS"), <Sk className="h-4 w-20" />)}</div>
                </div>
                <div className="border-l px-2">
                  <div className="text-[10.5px] text-muted-foreground font-bold mb-1">المصروفات</div>
                  <div className="text-base font-semibold text-rose-600 ltr-nums">{slot(formatAmount(Number(s.monthlyPaymentsILS), "ILS"), <Sk className="h-4 w-20" />)}</div>
                </div>
                <div className="px-2">
                  <div className="text-[10.5px] text-muted-foreground font-bold mb-1">صافي الحركة</div>
                  <div className="text-base font-semibold ltr-nums">{slot(formatAmount(monthlyNet, "ILS"), <Sk className="h-4 w-20" />)}</div>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Latest receipt vouchers */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 border-b py-3.5 px-5">
              <CardTitle className="text-[13.5px] font-extrabold">آخر سندات القبض</CardTitle>
              <span className="text-[11px] text-muted-foreground">أحدث 5 سندات</span>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="rv-center">رقم السند</TableHead>
                    <TableHead className="rv-center">التاريخ</TableHead>
                    <TableHead>الدافع</TableHead>
                    <TableHead className="rv-money">المبلغ</TableHead>
                    <TableHead className="rv-center">طريقة الدفع</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isLoadingReceipts ? (
                    Array.from({ length: 5 }).map((_, i) => (
                      <TableRow key={`sk-${i}`}>
                        <TableCell><Sk className="h-4 w-24" /></TableCell>
                        <TableCell><Sk className="h-4 w-20" /></TableCell>
                        <TableCell><Sk className="h-4 w-28" /></TableCell>
                        <TableCell className="rv-money"><Sk className="h-4 w-16" /></TableCell>
                        <TableCell><Sk className="h-4 w-14" /></TableCell>
                      </TableRow>
                    ))
                  ) : receiptsFailed ? (
                    // "The request failed" and "there are no receipts" are
                    // different facts; collapsing both into an empty table hid
                    // a 500 behind a plausible-looking empty state.
                    <TableRow>
                      <TableCell colSpan={5} className="text-center py-8">
                        <div className="text-[12.5px] font-bold text-destructive">تعذّر تحميل سندات القبض</div>
                        <button onClick={() => void refetchReceipts()} className="mt-1.5 text-[11.5px] font-bold text-destructive underline">
                          إعادة المحاولة
                        </button>
                      </TableCell>
                    </TableRow>
                  ) : latestReceipts.length === 0 ? (
                    <TableRow><TableCell colSpan={5} className="text-center py-8 text-muted-foreground">لا توجد سندات</TableCell></TableRow>
                  ) : latestReceipts.map((v: any) => (
                    <TableRow key={v.id} className="cursor-pointer" onClick={() => navigate("/receipt-vouchers?voucherId="+v.id)}>
                      <TableCell className="font-mono text-sm ltr-nums"><button className="text-primary hover:underline" onClick={e=>{e.stopPropagation();navigate("/receipt-vouchers?voucherId="+v.id);}}>{v.voucherNumber}</button></TableCell>
                      <TableCell className="ltr-nums">{formatDate(v.date)}</TableCell>
                      <TableCell>{v.payerName}</TableCell>
                      <TableCell className="font-medium rv-money"><span className="ltr-nums">{formatAmount(Number(v.amountILS), "ILS")}</span></TableCell>
                      <TableCell className="rv-center">
                        <div className="flex flex-wrap items-center justify-center gap-1">
                          <Badge variant="outline">{methodLabels[v.paymentMethod] ?? v.paymentMethod}</Badge>
                          {v.chequeStatus != null && (
                            <Badge variant={chequeStatusColors[v.chequeStatus] ?? "outline"}>{chequeStatusLabels[v.chequeStatus] ?? v.chequeStatus}</Badge>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>

        {/* Attention rail */}
        <div className="space-y-5">
          <Card>
            <CardHeader className="border-b py-3.5 px-5">
              <CardTitle className="text-[12px] font-extrabold flex items-center gap-2"><Activity size={14} />أحدث الحركات</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {isLoadingActivities ? (
                Array.from({ length: 5 }).map((_, i) => (
                  <div key={`ska-${i}`} className="flex gap-2.5 px-4 py-2.5 border-b last:border-b-0">
                    <span className="w-[7px] h-[7px] rounded-full mt-1.5 shrink-0 bg-foreground/10 animate-pulse" />
                    <span className="min-w-0 flex-1 space-y-1.5"><Sk className="h-3 w-full max-w-[180px]" /><Sk className="h-2.5 w-24" /></span>
                  </div>
                ))
              ) : activitiesFailed ? (
                <div className="p-6 text-center text-sm font-bold text-destructive">تعذّر تحميل الحركات</div>
              ) : ((activities as any[]) ?? []).length === 0 ? (
                <div className="p-6 text-center text-sm text-muted-foreground">لا توجد حركات</div>
              ) : ((activities as any[]) ?? []).slice(0, 8).map((a: any) => (
                <div key={a.id} className="flex gap-2.5 px-4 py-2.5 border-b last:border-b-0">
                  <span className={`w-[7px] h-[7px] rounded-full mt-1.5 shrink-0 ${a.type === "CREATE" ? "bg-emerald-600" : a.type === "DELETE" ? "bg-rose-600" : "bg-primary"}`} />
                  <span className="min-w-0">
                    <span className="block text-[12px] font-semibold truncate">{a.description}</span>
                    <span className="block text-[10.5px] text-muted-foreground ltr-nums" style={{ direction: "ltr", textAlign: "right" }}>
                      {a.type} · {formatDate(a.createdAt)}
                    </span>
                  </span>
                </div>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="border-b py-3.5 px-5">
              <CardTitle className="text-[12px] font-extrabold flex items-center gap-2">
                <AlertTriangle size={14} className="text-amber-600" />
                يتطلب انتباهك
                <span className="ltr-nums bg-secondary text-primary text-[10px] font-extrabold min-w-[18px] h-[18px] rounded-full flex items-center justify-center px-1.5">
                  {noticesFailed ? "—" : notices.length > 99 ? "99+" : notices.length}
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0 max-h-[340px] overflow-y-auto">
              {noticesFailed ? (
                <div className="p-6 text-center text-sm font-bold text-destructive">تعذّر تحميل التنبيهات</div>
              ) : notices.length === 0 ? (
                <div className="p-6 text-center text-sm text-muted-foreground">لا توجد تنبيهات</div>
              ) : notices.slice(0, 30).map(n => (
                <button
                  key={n.key}
                  onClick={() => navigate(n.path)}
                  className="w-full flex gap-2.5 px-4 py-3 border-b last:border-b-0 text-start"
                >
                  <span className={`w-[3px] self-stretch rounded-[2px] shrink-0 ${n.tone === "danger" ? "bg-destructive" : "bg-secondary"}`} />
                  <span className="min-w-0">
                    <span className="block text-[12px] font-bold truncate">{n.text}</span>
                    {n.detail && <span className="block text-[10.5px] text-muted-foreground truncate ltr-nums">{n.detail}</span>}
                  </span>
                </button>
              ))}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
