import {FinancialAction} from "@/components/FinancialOperations";
import { useEffect, useState, type ReactNode } from "react";
import { useLocation } from "wouter";
import { useGetDashboardSummary, useGetDashboardRecentActivity, useGetDashboardLatestReceipts, useGetAgingReport, getGetAgingReportQueryKey } from "@workspace/api-client-react";
import { LayoutDashboard, Wallet, Landmark, Users, Building2, FileText, Receipt, CreditCard, CalendarClock, AlertTriangle, AlertCircle, RefreshCw, ChevronLeft, Activity, FilePlus, UserRoundPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { TableReportOutput } from "@/components/TableReportOutput";
import { useNotices } from "@/components/layout/HeaderBar";
import { usePermissions, PermissionButton } from "@/lib/permissions";
import { requestOpenNew } from "@/lib/shortcuts";
import { formatAmount, formatDate } from "@/lib/format";
import { pmark, pmarkInteractive } from "@/lib/perf";

const methodLabels: Record<string, string> = { cash:"نقدي", cheque:"شيك", bank_transfer:"حوالة بنكية", other:"أخرى" };
const chequeLabels: Record<string, string> = { pending:"قيد التحصيل", deposited:"قيد التحصيل", cleared:"محصّل", bounced:"مرتجع", cancelled:"ملغى" };
const actionLabels: Record<string,string> = {CREATE:"إضافة",UPDATE:"تحديث",DELETE:"إلغاء / حذف",CANCEL:"إلغاء",RECONCILE:"مطابقة",REVERSE:"عكس",APPROVE:"اعتماد",CLOSE:"إقفال",REOPEN:"إعادة فتح",LOGIN:"دخول",LOGOUT:"خروج"};
const entityLabels: Record<string,string> = {tenant:"مستأجر",unit:"وحدة",contract:"عقد",receipt_voucher:"سند قبض",payment_voucher:"سند صرف",receipt:"سند قبض",payment:"سند صرف",cheque:"شيك",bank_account:"حساب بنكي",transfer:"تحويل",rent_charge:"استحقاق",charge_adjustment:"تعديل مالي",financial_period:"فترة مالية",document:"مستند",user:"مستخدم",settings:"إعدادات",contract_payment_plan:"خطة دفعات"};
const destinations: Record<string,[string,string]> = {tenant:["/tenants","tenantId"],unit:["/units","unitId"],contract:["/contracts","contractId"],receipt_voucher:["/receipt-vouchers","voucherId"],receipt:["/receipt-vouchers","voucherId"],payment_voucher:["/payment-vouchers","voucherId"],payment:["/payment-vouchers","voucherId"],cheque:["/cheques","chequeId"],bank_account:["/bank-accounts","bankId"],transfer:["/transfers","transferId"],rent_charge:["/receivables","chargeId"]};
const activityPath=(type:string,id:number|null|undefined)=>id&&destinations[type]?destinations[type][0]+"?"+destinations[type][1]+"="+id:null;
const finite=(v:unknown):v is number=>typeof v==="number"&&Number.isFinite(v);
const money=(v:unknown)=>finite(v)?formatAmount(v,"ILS"):"—";
const count=(v:unknown)=>finite(v)?String(v):"—";
const sum=(a:unknown,b:unknown)=>finite(a)&&finite(b)?Math.round((a+b)*100)/100:undefined;
const diff=(a:unknown,b:unknown)=>finite(a)&&finite(b)?Math.round((a-b)*100)/100:undefined;
function Sk(){return <span aria-hidden="true" className="inline-block h-5 w-16 max-w-full animate-pulse rounded bg-current opacity-15"/>;}
function Metric({label,value,detail,icon:Icon,onClick,dark=false}:{label:string;value:ReactNode;detail?:ReactNode;icon:typeof Wallet;onClick?:()=>void;dark?:boolean}){
  const content=<><span className={dark?"flex items-center gap-2 text-xs text-white/75":"flex items-center gap-2 text-xs text-muted-foreground"}><Icon size={18} className="shrink-0" aria-hidden="true"/>{label}{onClick&&<ChevronLeft size={14} className="ms-auto shrink-0" aria-hidden="true"/>}</span><span className="block text-xl font-bold leading-snug tabular-nums [overflow-wrap:anywhere]">{value}</span>{detail&&<span className={dark?"block text-xs text-white/70":"block text-xs text-muted-foreground"}>{detail}</span>}</>;
  return onClick?<button type="button" className="min-w-0 w-full rounded-xl border border-current/10 p-3 text-start space-y-1.5 hover:bg-current/5" onClick={onClick}>{content}</button>:<div className="min-w-0 rounded-xl border border-current/10 p-3 space-y-1.5">{content}</div>;
}
function Section({title,icon:Icon,action,children}:{title:string;icon:typeof Wallet;action?:ReactNode;children:ReactNode}){
  return <Card className="min-w-0"><CardHeader className="flex flex-wrap flex-row items-center justify-between gap-2 space-y-0 border-b p-3"><CardTitle className="flex items-center gap-2 text-sm"><Icon size={18} aria-hidden="true"/>{title}</CardTitle>{action}</CardHeader><CardContent className="p-3">{children}</CardContent></Card>;
}
const noticeGroups=[{label:"الكل",value:"all"},{label:"التحصيل",value:"tb"},{label:"الشيكات",value:"cheques"},{label:"العقود",value:"ce"},{label:"الاستحقاقات",value:"charges"}];
const noticeCategory=(key:string)=>key.startsWith("cq")||key.startsWith("cb")?"cheques":key.startsWith("cm")||key.startsWith("co")?"charges":key.slice(0,2);

export default function Dashboard(){
  const {data:summary,isError:summaryFailed,isFetching:summaryFetching,refetch:refetchSummary,dataUpdatedAt}=useGetDashboardSummary();
  const s=summary as (typeof summary & {activeContractRemainingILS?:number|null;activeContractYearRemainingILS?:number|null;activeContractReviewCount?:number});
  const {data:activities,isLoading:isLoadingActivities,isError:activitiesFailed,refetch:refetchActivities}=useGetDashboardRecentActivity();
  const {data:latestData=[],isLoading:isLoadingReceipts,isError:receiptsFailed,refetch:refetchReceipts}=useGetDashboardLatestReceipts();
  const {notices,failed:noticesFailed,loading:noticesLoading,refresh:refreshNotices}=useNotices();
  const [agingOpen,setAgingOpen]=useState(false);
  const aging=useGetAgingReport(undefined,{query:{queryKey:getGetAgingReportQueryKey(),enabled:agingOpen}});
  const [noticeGroup,setNoticeGroup]=useState("all"),[activityGroup,setActivityGroup]=useState("all");
  const [,navigate]=useLocation();
  const {canWrite}=usePermissions();
  useEffect(()=>{pmark("dash:mounted");},[]);
  useEffect(()=>{if(s)pmark("dash:kpis");},[s]);
  useEffect(()=>{if(!isLoadingReceipts)pmark("dash:charts");},[isLoadingReceipts]);
  useEffect(()=>{if(!isLoadingActivities)pmark("dash:activity");},[isLoadingActivities]);
  useEffect(()=>{if(s&&!isLoadingReceipts&&!isLoadingActivities)pmarkInteractive();},[s,isLoadingReceipts,isLoadingActivities]);
  const ready=!!s&&!summaryFailed;
  const slot=(v:ReactNode)=>ready?v:summaryFailed?"—":<Sk/>;
  const liquid=sum(s?.cashBalanceILS,s?.totalBankBalanceILS);
  const chequeNet=diff(s?.pendingIncomingChequesILS,s?.pendingOutgoingChequesILS);
  const expected=sum(liquid,chequeNet);
  const currentNet=s?.ledgerFlowAvailable?diff(s.monthlyReceiptsILS,s.monthlyPaymentsILS):undefined;
  const previousNet=diff(s?.previousMonthReceiptsILS,s?.previousMonthPaymentsILS);
  const occupied=finite(s?.totalUnits)&&s.totalUnits>0&&finite(s.occupiedUnits)?Math.round(s.occupiedUnits/s.totalUnits*100):undefined;
  const collectionRate=finite(s?.dueRentILS)&&s.dueRentILS>0&&finite(s.allocatedDueRentILS)?Math.round(s.allocatedDueRentILS/s.dueRentILS*1000)/10:undefined;
  const asOf=s?.asOf;
  const currentMonth=asOf?asOf.slice(0,7):"الشهر الحالي";
  const noticesShown=notices.filter(n=>noticeGroup==="all"||noticeCategory(n.key)===noticeGroup).sort((a,b)=>Number(b.tone==="danger")-Number(a.tone==="danger"));
  const activityRows=(activities??[]).filter(a=>activityGroup==="all"||(activityGroup==="receipt"?["receipt","receipt_voucher"].includes(a.entityType??""):activityGroup==="payment"?["payment","payment_voucher"].includes(a.entityType??""):a.entityType===activityGroup)).slice(0,8);
  const rows:(string|number|null)[][]=[
    ["السيولة الفعلية",liquid??null],["الصندوق",s?.cashBalanceILS??null],["البنوك",s?.totalBankBalanceILS??null],["الشيكات الواردة المعلقة",s?.pendingIncomingChequesILS??null],["الشيكات الصادرة المعلقة",s?.pendingOutgoingChequesILS??null],["السيولة المتوقعة (غير مضمونة)",expected??null],
    ["المتبقي حتى نهاية العقود النشطة",s?.activeContractRemainingILS??null],["المتبقي حتى نهاية العام",s?.activeContractYearRemainingILS??null],["إجمالي الذمم المسجلة",s?.totalReceivableILS??null],["المتأخرات",s?.overdueReceivableILS??null],["غير المتأخرة",s?.currentReceivableILS??null],["استحقاقات الإيجار خلال 7 أيام",s?.dueNext7ILS??null],["استحقاقات الإيجار خلال 30 يوماً",s?.dueNext30ILS??null],["صافي الإيجارات المولدة المستحقة حتى اليوم",s?.dueRentILS??null],["المقبوضات المخصصة لهذه الإيجارات",s?.allocatedDueRentILS??null],["مبالغ بلا استحقاقات",s?.unaccruedRentILS??null],["تحميل زائد",s?.overAccruedRentILS??null],
    ["مقبوضات الشهر حسب الترحيل",s?.ledgerFlowAvailable?s.monthlyReceiptsILS:null],["مدفوعات الشهر حسب الترحيل",s?.ledgerFlowAvailable?s.monthlyPaymentsILS:null],["صافي حركة الشهر",currentNet??null],["مقبوضات الشهر السابق",s?.previousMonthReceiptsILS??null],["مدفوعات الشهر السابق",s?.previousMonthPaymentsILS??null],["صافي الشهر السابق",previousNet??null],["قيمة العقود المتفق عليها",s?.activeContractTotalILS??null],["صافي العقود بعد التعديلات",s?.activeContractNetTotalILS??null],
  ];
  return <div className="space-y-4" data-testid="numeric-dashboard">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div><h1 className="text-2xl font-extrabold tracking-tight"><LayoutDashboard size={24} aria-hidden="true"/>لوحة التحكم</h1><p className="mt-1 text-xs text-muted-foreground">السيولة، التحصيل، والمتابعة اليومية</p>{ready&&dataUpdatedAt>0&&<p className="mt-1 text-xs text-muted-foreground">آخر تحديث: <span className="ltr-nums">{new Date(dataUpdatedAt).toLocaleString("en-GB")}</span></p>}</div>
      <div className="flex flex-wrap gap-2"><Button variant="outline" size="sm" disabled={summaryFetching} onClick={()=>{void refetchSummary();void refetchActivities();void refetchReceipts();void refreshNotices();if(agingOpen)void aging.refetch();}}><RefreshCw size={16} className={summaryFetching?"animate-spin":""}/>تحديث</Button>{ready&&!summaryFetching&&<TableReportOutput title="الملخص الإداري للعمارة" filename="riviera-management-summary" context={"تاريخ المؤشرات: "+(asOf??"غير متوفر")} headers={["المؤشر","المبلغ بالشيكل"]} rows={rows} note="السيولة المتوقعة تقدير مشروط بتحصيل وصرف الشيكات. الحركة الشهرية وفق تاريخ القيد، لا تاريخ التحصيل المصرفي المستقل."/>}</div>
    </div>
    {summaryFailed&&<div role="alert" className="flex items-center gap-2 rounded-lg border border-destructive/30 p-3 text-sm text-destructive"><AlertCircle size={18} className="shrink-0"/>تعذّر تحميل المؤشرات المالية؛ القيم غير متوفرة وليست صفراً.</div>}
    <div className="rv-bar rounded-xl text-white p-4 space-y-3">
      <div><div className="text-xs text-white/75">إجمالي السيولة الفعلية — الصندوق والبنوك فقط</div><div data-testid="dash-liquidity" className="text-2xl font-extrabold text-secondary mt-1">{slot(<span className="ltr-nums">{money(liquid)}</span>)}</div></div>
      <div className="grid grid-cols-2 gap-2"><Metric dark label="الصندوق النقدي" value={slot(<span className="ltr-nums">{money(s?.cashBalanceILS)}</span>)} icon={Wallet} onClick={()=>navigate("/cash-fund")}/><Metric dark label="الحسابات البنكية" value={slot(<span className="ltr-nums">{money(s?.totalBankBalanceILS)}</span>)} icon={Landmark} onClick={()=>navigate("/bank-accounts")}/></div>
    </div>
    <div className="grid grid-cols-1 min-[360px]:grid-cols-2 xl:grid-cols-4 gap-2">
      <Metric label="المتبقي حتى نهاية العقود النشطة" value={slot(<span className="ltr-nums">{money(s?.activeContractRemainingILS)}</span>)} detail={slot(<span>حتى نهاية {s?.asOf?.slice(0,4)??"العام"}: {money(s?.activeContractYearRemainingILS)}{(s?.activeContractReviewCount??0)>0?" · يحتاج مراجعة":""}</span>)} icon={Wallet} onClick={()=>navigate("/receivables")}/>
      <Metric label="الشيكات الواردة المعلقة" value={slot(<span className="ltr-nums">{money(s?.pendingIncomingChequesILS)}</span>)} detail="ليست سيولة متاحة" icon={CreditCard} onClick={()=>navigate("/cheques")}/>
      <Metric label="إشغال العمارة" value={slot(occupied===undefined?"—":occupied+"%")} detail={slot(<>{count(s?.occupiedUnits)} مؤجرة · {count(s?.vacantUnits)} شاغرة</>)} icon={Building2} onClick={()=>navigate("/units")}/>
      <Metric label="العقود النشطة" value={slot(count(s?.activeContracts))} detail={slot(<>{count(s?.expiringContractsSoon)} تنتهي خلال 30 يوماً</>)} icon={FileText} onClick={()=>navigate("/contracts")}/>
    </div>
    {canWrite&&<Section title="الإجراءات السريعة" icon={FilePlus}><div className="grid grid-cols-2 md:grid-cols-4 gap-2"><FinancialAction operation={{kind:"receipt"}}>سند قبض جديد</FinancialAction><FinancialAction operation={{kind:"payment"}}>سند صرف جديد</FinancialAction><FinancialAction operation={{kind:"transfer"}}>تحويل مالي</FinancialAction>{[{label:"عقد جديد",path:"/contracts",icon:FilePlus},{label:"مستأجر جديد",path:"/tenants",icon:UserRoundPlus}].map(a=><PermissionButton key={a.path} variant="outline" className="h-auto min-h-10 py-2 whitespace-normal" onClick={()=>requestOpenNew(a.path,navigate)}><a.icon size={16}/>{a.label}</PermissionButton>)}</div></Section>}
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 items-start">
      <Section title="مركز المتابعة" icon={AlertTriangle} action={<span className="text-xs text-muted-foreground">{noticesFailed||noticesLoading?"—":notices.length+" تنبيه"}</span>}>
        <div className="flex flex-wrap gap-1 mb-2">{noticeGroups.map(g=><Button key={g.value} variant={noticeGroup===g.value?"default":"outline"} size="sm" aria-pressed={noticeGroup===g.value} onClick={()=>setNoticeGroup(g.value)}>{g.label}</Button>)}</div>
        {noticesFailed?<p role="alert" className="text-sm text-destructive">تعذّر تحميل التنبيهات</p>:noticesLoading?<p className="text-sm text-muted-foreground">جارٍ التحميل…</p>:noticesShown.length===0?<p className="text-sm text-muted-foreground">لا توجد تنبيهات في هذا التصنيف</p>:<div className="max-h-72 overflow-y-auto divide-y">{noticesShown.map(n=><button type="button" key={n.key} className="w-full flex items-start gap-2 p-2 text-start hover:bg-muted/50" onClick={()=>navigate(n.path)}><n.icon size={16} className={n.tone==="danger"?"text-destructive shrink-0":"text-amber-600 shrink-0"}/><span className="min-w-0 flex-1"><span className="block text-sm font-medium break-words">{n.text}</span>{n.detail&&<span className="block text-xs text-muted-foreground break-words">{n.detail}</span>}</span><ChevronLeft size={16} className="shrink-0"/></button>)}</div>}
        {ready&&finite(s?.expiredActiveContracts)&&s.expiredActiveContracts>0&&<Button variant="ghost" className="mt-2 h-auto whitespace-normal text-destructive" onClick={()=>navigate("/contracts")}>{s.expiredActiveContracts} عقد نشط تجاوز تاريخ الانتهاء</Button>}
      </Section>
      <Section title="الشيكات والسيولة المتوقعة" icon={CreditCard} action={<Button size="sm" variant="ghost" onClick={()=>navigate("/cheques")}>الشيكات <ChevronLeft size={16}/></Button>}>
        <dl className="space-y-2 text-sm">{[["واردة غير محصلة",s?.pendingIncomingChequesILS],["صادرة غير مصروفة",s?.pendingOutgoingChequesILS],["صافي الشيكات المعلقة",chequeNet],["السيولة المتوقعة",expected]].map(([label,value])=><div key={String(label)} className="flex flex-wrap items-center justify-between gap-2 border-b pb-2 last:border-0"><dt>{label}</dt><dd className="font-semibold ltr-nums">{slot(money(value))}</dd></div>)}</dl><p className="text-xs text-muted-foreground mt-2">تقدير مشروط، وليس رصيداً متاحاً للصرف. لا يشمل التزامات أخرى.</p>
      </Section>
      <Section title="الحركة المالية حسب تاريخ الترحيل" icon={Activity} action={<Button size="sm" variant="ghost" onClick={()=>navigate("/ledger-audit")}>دفتر الأستاذ <ChevronLeft size={16}/></Button>}>
        <Table><TableHeader><TableRow><TableHead>المؤشر</TableHead><TableHead className="rv-money">{currentMonth} حتى اليوم</TableHead><TableHead className="rv-money">الشهر السابق كاملاً</TableHead></TableRow></TableHeader><TableBody>{[["المقبوضات",s?.ledgerFlowAvailable?s.monthlyReceiptsILS:undefined,s?.previousMonthReceiptsILS],["المدفوعات",s?.ledgerFlowAvailable?s.monthlyPaymentsILS:undefined,s?.previousMonthPaymentsILS],["صافي الحركة",currentNet,previousNet]].map(([label,a,b])=><TableRow key={String(label)}><TableCell className="font-medium">{label}</TableCell><TableCell className="rv-money"><span className="ltr-nums">{slot(money(a))}</span></TableCell><TableCell className="rv-money"><span className="ltr-nums">{slot(money(b))}</span></TableCell></TableRow>)}</TableBody></Table><p className="mt-2 text-xs text-muted-foreground">صافي القيود على الصندوق والبنوك؛ لا يشمل التحويلات الداخلية. تاريخ قيد الشيك هو تاريخ الاستحقاق وفق السياسة الحالية.</p>
      </Section>
      <Section title="التحصيل والاستحقاقات" icon={CalendarClock} action={<Button size="sm" variant="ghost" onClick={()=>navigate("/receivables")}>الاستحقاقات <ChevronLeft size={16}/></Button>}>
        <dl className="space-y-2 text-sm">{[["إجمالي الذمم المسجلة",s?.totalReceivableILS],["متأخرات مسجلة",s?.overdueReceivableILS],["ذمم غير متأخرة (تشمل المستقبل)",s?.currentReceivableILS],["إيجارات غير مسددة تستحق خلال 7 أيام",s?.dueNext7ILS],["إيجارات غير مسددة تستحق خلال 30 يوماً",s?.dueNext30ILS],["بلا استحقاقات مولدة",s?.unaccruedRentILS],["تحميل زائد",s?.overAccruedRentILS]].map(([label,value])=><div key={String(label)} className="flex flex-wrap justify-between gap-2 border-b pb-2 last:border-0"><dt>{label}</dt><dd className="font-semibold ltr-nums">{slot(money(value))}</dd></div>)}</dl><div className="mt-2 border-t pt-2 text-sm"><span className="font-semibold">نسبة سداد الإيجارات المولدة المستحقة: {slot(collectionRate===undefined?"—":collectionRate+"%")}</span><p className="text-xs text-muted-foreground">المقبوضات المخصصة ÷ صافي الاستحقاقات الإيجارية حتى اليوم بعد التعديلات؛ تستثني الفترات غير المولدة.</p></div><p className="text-xs text-muted-foreground mt-2">الفترتان 7 و30 يوماً متداخلتان؛ ليستا توقعاً مضموناً للتحصيل ولا تجمعان معاً.</p>
        <Button variant="outline" size="sm" className="mt-3" aria-expanded={agingOpen} onClick={()=>setAgingOpen(x=>!x)}>{agingOpen?"إخفاء أعمار الذمم":"عرض أعمار الذمم"}</Button>
        {agingOpen&&(aging.isError?<p role="alert" className="text-sm text-destructive mt-2">تعذّر تحميل أعمار الذمم <Button variant="ghost" size="sm" onClick={()=>void aging.refetch()}>إعادة المحاولة</Button></p>:aging.isLoading?<p className="text-xs mt-2">جارٍ التحميل…</p>:<dl className="mt-2 space-y-1 text-sm">{[["1–30 يوماً",aging.data?.totals?.d1_30],["31–60 يوماً",aging.data?.totals?.d31_60],["61–90 يوماً",aging.data?.totals?.d61_90],["أكثر من 90 يوماً",aging.data?.totals?.d90_plus]].map(([label,value])=><div key={String(label)} className="flex justify-between gap-2"><dt>{label}</dt><dd className="ltr-nums">{money(value)}</dd></div>)}</dl>)}
      </Section>
      <Section title="العقار والعقود" icon={Building2}>
        <div className="grid grid-cols-2 gap-2"><Metric label="الوحدات" value={slot(count(s?.totalUnits))} detail={slot(<>{count(s?.occupiedUnits)} مؤجرة · {count(s?.vacantUnits)} شاغرة</>)} icon={Building2} onClick={()=>navigate("/units")}/><Metric label="المستأجرون" value={slot(count(s?.totalTenants))} icon={Users} onClick={()=>navigate("/tenants")}/></div>
        <dl className="mt-3 text-sm space-y-2">{[["تنتهي خلال 30 يوماً",s?.expiringContractsSoon],["تنتهي خلال 31–60 يوماً",diff(s?.expiringContractsNext60,s?.expiringContractsSoon)],["تجاوزت تاريخ الانتهاء",s?.expiredActiveContracts]].map(([label,value])=><div key={String(label)} className="flex justify-between gap-2"><dt>{label}</dt><dd>{slot(count(value))}</dd></div>)}</dl>
        <dl className="mt-3 pt-2 border-t space-y-2 text-sm"><div className="flex flex-wrap justify-between gap-2"><dt>القيمة المتفق عليها للعقود النشطة</dt><dd className="ltr-nums font-semibold">{slot(money(s?.activeContractTotalILS))}</dd></div><div className="flex flex-wrap justify-between gap-2"><dt>الصافي بعد التعديلات</dt><dd className="ltr-nums font-semibold">{slot(money(s?.activeContractNetTotalILS))}</dd></div></dl><p className="mt-2 text-xs text-muted-foreground">قيمة كامل مدة العقود، وليست إيراداً محققاً أو رصيداً مستحقاً.</p>
      </Section>
      <Section title="أحدث الحركات الإدارية" icon={Activity}>
        <div className="flex flex-wrap gap-1 mb-2">{[{v:"all",l:"الكل"},{v:"receipt",l:"قبض"},{v:"payment",l:"صرف"},{v:"cheque",l:"شيكات"}].map(t=><Button key={t.v} variant={activityGroup===t.v?"default":"outline"} size="sm" aria-pressed={activityGroup===t.v} onClick={()=>setActivityGroup(t.v)}>{t.l}</Button>)}</div>
        {activitiesFailed?<p role="alert" className="text-destructive text-sm">تعذّر تحميل الحركات <Button variant="ghost" size="sm" onClick={()=>void refetchActivities()}>إعادة المحاولة</Button></p>:isLoadingActivities?<p className="text-xs">جارٍ التحميل…</p>:activityRows.length===0?<p className="text-xs text-muted-foreground">لا توجد حركات ضمن أحدث السجلات</p>:<div className="divide-y">{activityRows.map(a=>{const type=a.entityType??"",path=activityPath(type,a.entityId);const label=(actionLabels[a.type]??"إجراء")+" — "+(entityLabels[type]??"سجل")+(a.entityId?" #"+a.entityId:"");return <div key={a.id} className="flex items-center justify-between gap-2 py-2 text-sm"><span className="min-w-0">{path?<button className="text-primary text-start hover:underline" onClick={()=>navigate(path)}>{label}</button>:label}</span><span className="text-xs text-muted-foreground ltr-nums">{formatDate(a.createdAt)}</span></div>;})}</div>}
        <Button variant="ghost" size="sm" onClick={()=>navigate("/audit-log")}>سجل التدقيق <ChevronLeft size={16}/></Button>
      </Section>
    </div>
    <Section title="آخر سندات القبض" icon={Receipt} action={<Button variant="ghost" size="sm" onClick={()=>navigate("/receipt-vouchers")}>جميع السندات <ChevronLeft size={16}/></Button>}>
      <Table><TableHeader><TableRow><TableHead className="rv-center">رقم السند</TableHead><TableHead className="rv-center">التاريخ</TableHead><TableHead>الدافع</TableHead><TableHead className="rv-money">المبلغ</TableHead><TableHead className="rv-center">طريقة الدفع</TableHead></TableRow></TableHeader><TableBody>{isLoadingReceipts?<TableRow><TableCell colSpan={5} className="text-center">جارٍ التحميل…</TableCell></TableRow>:receiptsFailed?<TableRow><TableCell colSpan={5} className="text-center text-destructive">تعذّر تحميل سندات القبض <Button variant="ghost" size="sm" onClick={()=>void refetchReceipts()}>إعادة المحاولة</Button></TableCell></TableRow>:latestData.length===0?<TableRow><TableCell colSpan={5} className="text-center">لا توجد سندات</TableCell></TableRow>:latestData.map(v=><TableRow key={v.id}><TableCell className="rv-center"><button className="text-primary ltr-nums hover:underline" onClick={()=>navigate("/receipt-vouchers?voucherId="+v.id)}>{v.voucherNumber}</button></TableCell><TableCell className="ltr-nums">{formatDate(v.date)}</TableCell><TableCell>{v.payerName}</TableCell><TableCell className="rv-money"><span className="ltr-nums">{money(v.amountILS)}</span></TableCell><TableCell className="rv-center"><div className="flex flex-wrap justify-center gap-1"><Badge variant="outline">{methodLabels[v.paymentMethod]??"أخرى"}</Badge>{v.chequeStatus&&<Badge variant={v.chequeStatus==="bounced"?"destructive":"secondary"}>{chequeLabels[v.chequeStatus]??"—"}</Badge>}</div></TableCell></TableRow>)}</TableBody></Table>
    </Section>
  </div>;
}
