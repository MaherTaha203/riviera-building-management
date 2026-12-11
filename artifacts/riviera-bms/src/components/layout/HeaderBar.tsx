import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import {
  useListTenants, useListUnits, useListContracts, useListReceiptVouchers,
  useListPaymentVouchers, useListCheques, useListBankAccounts, useGetExchangeRates,
  useGetDashboardNotices, getGetExchangeRatesQueryKey,
  getListTenantsQueryKey, getListUnitsQueryKey, getListContractsQueryKey,
  getListReceiptVouchersQueryKey, getListPaymentVouchersQueryKey,
  getListChequesQueryKey, getListBankAccountsQueryKey,
} from "@workspace/api-client-react";
import { usePermissions } from "@/lib/permissions";
import { pmark } from "@/lib/perf";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Search, Bell, Users, Home, FileText, Receipt, CreditCard, Files, Landmark, Menu, CalendarClock, AlertTriangle,
} from "lucide-react";
import { formatDate } from "@/lib/format";

// Approved design tokens (identity: navy sidebar family)

// ---------------------------------------------------------------------------
// Global search (V1.1 §1) — searches tenants / units / contracts / receipt
// vouchers / payment vouchers / cheques / bank accounts as you type, and
// navigates to the module on selection. Data comes from the existing list
// hooks (shared react-query cache with the pages; no new APIs).
// ---------------------------------------------------------------------------

interface Hit {
  group: string;
  icon: any;
  path: string;
  title: string;
  subtitle?: string;
  key: string;
}

function matches(q: string, ...fields: Array<unknown>): boolean {
  return fields.some(f => f != null && String(f).toLowerCase().includes(q));
}

function GlobalSearch() {
  const [, navigate] = useLocation();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  const searchId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const searching = open && q.trim().length >= 2;
  const searchOptions = (queryKey: readonly unknown[]) => ({ query: { queryKey, enabled: searching } });
  const tenantsQuery = useListTenants(searchOptions(getListTenantsQueryKey()));
  const unitsQuery = useListUnits(searchOptions(getListUnitsQueryKey()));
  const contractsQuery = useListContracts(searchOptions(getListContractsQueryKey()));
  const receiptsQuery = useListReceiptVouchers(searchOptions(getListReceiptVouchersQueryKey()));
  const paymentsQuery = useListPaymentVouchers(searchOptions(getListPaymentVouchersQueryKey()));
  const chequesQuery = useListCheques(undefined, searchOptions(getListChequesQueryKey()));
  const banksQuery = useListBankAccounts(searchOptions(getListBankAccountsQueryKey()));

  const { data: tenants } = tenantsQuery;
  const { data: units } = unitsQuery;
  const { data: contracts } = contractsQuery;
  const { data: receipts } = receiptsQuery;
  const { data: payments } = paymentsQuery;
  const { data: cheques } = chequesQuery;
  const { data: banks } = banksQuery;
  const queries = [tenantsQuery, unitsQuery, contractsQuery, receiptsQuery, paymentsQuery, chequesQuery, banksQuery];
  const loading = queries.some((query) => query.isPending && query.isFetching);
  const failed = queries.some((query) => query.isError);

  // Close the results panel when clicking anywhere else.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const hits = useMemo<Hit[]>(() => {
    const query = q.trim().toLowerCase();
    if (query.length < 2) return [];
    const out: Hit[] = [];
    const take = <T,>(rows: T[], f: (r: T) => Hit | null) => {
      let n = 0;
      for (const r of rows) {
        const h = f(r);
        if (h) { out.push(h); if (++n >= 5) break; }
      }
    };
    take(tenants ?? [], (t: any) =>
      matches(query, t.name, t.phone, t.idNumber) ? { group: "المستأجرون", icon: Users, path: "/tenants?tenantId="+t.id, title: t.name, subtitle: t.phone ?? "", key: `t${t.id}` } : null);
    take(units ?? [], (u: any) =>
      matches(query, u.unitNumber, u.floor, u.type) ? { group: "الوحدات", icon: Home, path: "/units?unitId="+u.id, title: `وحدة ${u.unitNumber}`, subtitle: u.status === "occupied" ? "مؤجرة" : "شاغرة", key: `u${u.id}` } : null);
    take(contracts ?? [], (c: any) =>
      matches(query, c.contractNumber, c.tenantName, c.unitNumber) ? { group: "العقود", icon: FileText, path: "/contracts?contractId="+c.id, title: c.contractNumber, subtitle: c.tenantName ?? "", key: `c${c.id}` } : null);
    take(receipts ?? [], (v: any) =>
      matches(query, v.voucherNumber, v.payerName) ? { group: "سندات القبض", icon: Receipt, path: "/receipt-vouchers?voucherId="+v.id, title: v.voucherNumber, subtitle: v.payerName ?? "", key: `r${v.id}` } : null);
    take(payments ?? [], (v: any) =>
      matches(query, v.voucherNumber, v.beneficiaryName, v.category) ? { group: "سندات الصرف", icon: CreditCard, path: "/payment-vouchers?voucherId="+v.id, title: v.voucherNumber, subtitle: v.beneficiaryName ?? "", key: `p${v.id}` } : null);
    take(cheques ?? [], (ch: any) =>
      matches(query, ch.chequeNumber, ch.drawerName, ch.bankName) ? { group: "الشيكات", icon: Files, path: "/cheques?chequeId="+ch.id, title: `شيك ${ch.chequeNumber}`, subtitle: ch.bankName ?? "", key: `q${ch.id}` } : null);
    take(banks ?? [], (b: any) =>
      matches(query, b.accountName, b.accountNumber, b.bankName) ? { group: "الحسابات البنكية", icon: Landmark, path: "/bank-accounts?bankId="+b.id, title: b.accountName, subtitle: b.bankName ?? "", key: `b${b.id}` } : null);
    return out;
  }, [q, tenants, units, contracts, receipts, payments, cheques, banks]);

  const groups = useMemo(() => {
    const m = new Map<string, Hit[]>();
    for (const h of hits) {
      if (!m.has(h.group)) m.set(h.group, []);
      m.get(h.group)!.push(h);
    }
    return [...m.entries()];
  }, [hits]);

  const go = (h: Hit) => {
    setOpen(false);
    setQ("");
    navigate(h.path);
  };

  return (
    <div
      ref={boxRef}
      role="search"
      className="relative w-full max-w-[360px]"
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={event => {
        if (event.key === "Escape" && searching) {
          inputRef.current?.focus();
          setOpen(false);
        }
      }}
    >
      <Search size={16} className="absolute start-3.5 top-1/2 -translate-y-1/2 text-white/50 pointer-events-none" />
      <input
        ref={inputRef}
        type="search"
        aria-label="بحث شامل"
        aria-controls={searching ? searchId : undefined}
        value={q}
        onChange={e => { setQ(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        placeholder="بحث شامل... (مستأجر، وحدة، عقد، سند، شيك)"
        className="w-full h-10 rounded-full border border-white/10 bg-white/[0.08] text-[12.5px] text-white placeholder:text-white/45 pr-10 pl-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white focus:border-primary focus:bg-white/[0.13]"
        data-global-search
      />
      {searching && (
        <div id={searchId} aria-busy={loading} className="absolute top-full mt-1 right-0 left-0 z-50 rounded-md border bg-popover text-popover-foreground shadow-md max-h-96 overflow-y-auto">
          <div role="status" className={groups.length ? "sr-only" : "p-4 text-sm text-muted-foreground text-center"}>
            {loading ? "جارٍ البحث…" : failed ? "تعذّر تحميل بعض نتائج البحث" : hits.length ? `عدد نتائج البحث: ${hits.length}` : "لا توجد نتائج"}
          </div>
          {groups.map(([group, rows]) => (
            <div key={group} className="py-1">
              <div className="px-3 py-1 text-[11px] font-semibold text-muted-foreground">{group}</div>
              {rows.map(h => {
                const Icon = h.icon;
                return (
                  <button
                    type="button"
                    key={h.key}
                    onClick={() => go(h)}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-start"
                  >
                    <Icon size={14} className="text-muted-foreground shrink-0" />
                    <span className="font-medium truncate">{h.title}</span>
                    {h.subtitle && <span className="text-xs text-muted-foreground truncate mr-auto">{h.subtitle}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Notifications (V1.1 §3) — derived live from existing data. Exported so the
// dashboard's "يتطلب انتباهك" rail (approved design) reuses the same source.
// ---------------------------------------------------------------------------

export interface Notice {
  key: string;
  icon: any;
  path: string;
  text: string;
  detail?: string;
  tone: "warn" | "danger";
}

export function useNotices() {
  // Server-computed (one small request) instead of pulling three full lists on
  // every page. The item shape is minimal data; the icon/path/text are mapped
  // here so the display is identical to before.
  //
  // `failed` is returned alongside the list because an empty list and a failed
  // request are not the same thing: callers used to render "no alerts" (and a
  // zero badge) for both, which quietly reports an all-clear for a building
  // whose overdue tenants and bounced cheques simply could not be fetched.
  const { data: items = [], isError: failed, isLoading: loading, refetch: refresh } = useGetDashboardNotices();

  const notices = useMemo(() => {
    const out: Notice[] = [];
    for (const n of items as any[]) {
      switch (n.kind) {
        case "contract_expiring":
          out.push({ key: `ce${n.refId}`, icon: FileText, path: "/contracts?contractId="+n.refId, tone: "warn", text: `عقد ${n.num} ينتهي قريباً`, detail: `${n.name ?? ""} — ${formatDate(n.date)}` });
          break;
        case "cheque_due":
          out.push({ key: `cq${n.refId}`, icon: Files, path: "/cheques?chequeId="+n.refId, tone: "warn", text: `شيك ${n.num} مستحق`, detail: `${n.name ?? ""} — ${formatDate(n.date)}` });
          break;
        case "cheque_bounced":
          out.push({ key: `cb${n.refId}`, icon: Files, path: "/cheques?chequeId="+n.refId, tone: "danger", text: `شيك ${n.num} مرتجع`, detail: n.name ?? "" });
          break;
        case "tenant_overdue":
          // amount is now the past-due slice of the aging report, not the
          // legacy tenants.balance column (which counted money collected and
          // so could never flag a tenant who simply had not paid).
          out.push({ key: `tb${n.refId}`, icon: Users, path: "/arrears?tenantId="+n.refId, tone: "danger", text: `${n.name} — متأخرات`, detail: `${Number(n.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })} ILS` });
          break;
        case "charges_missing":
          out.push({ key: `cm${n.refId}`, icon: CalendarClock, path: "/receivables?contractId="+n.refId, tone: "warn", text: `عقد ${n.num} — فترات بلا استحقاقات`, detail: `${n.name ?? ""} — لم يُولَّد ما قيمته ${Number(n.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })} ILS` });
          break;
        // The opposite error, and the dangerous direction: a charge asking for
        // more than its period costs overstates what the tenant owes, so it is
        // flagged as a problem, not a reminder.
        case "charges_over":
          out.push({ key: `co${n.refId}`, icon: AlertTriangle, path: "/receivables?contractId="+n.refId, tone: "danger", text: `عقد ${n.num} — تحميل زائد على المستأجر`, detail: `${n.name ?? ""} — ${Number(n.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })} ILS فوق قيمة الفترات` });
          break;
      }
    }
    return out;
  }, [items]);

  return { notices, failed, loading, refresh };
}

function NotificationsBell() {
  const [, navigate] = useLocation();
  const [open, setOpen] = useState(false);
  const { notices, failed: noticesFailed } = useNotices();

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          className="relative h-9 w-9 rounded-full flex items-center justify-center text-white/70"
          type="button"
          aria-label="التنبيهات"
          title="التنبيهات"
        >
          <Bell size={16} aria-hidden="true" />
          {notices.length > 0 && (
            <span className="absolute -top-1 -left-1 min-w-[16px] h-4 px-1 rounded-full bg-destructive text-destructive-foreground text-[10px] font-bold flex items-center justify-center leading-none ltr-nums">
              {notices.length > 99 ? "99+" : notices.length}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0" dir="rtl">
        <div className="px-3 py-2 border-b text-sm font-semibold">التنبيهات ({noticesFailed ? "—" : notices.length})</div>
        <div className="max-h-80 overflow-y-auto">
          {noticesFailed ? (
            <div className="p-6 text-center text-sm font-bold text-destructive">تعذّر تحميل التنبيهات</div>
          ) : notices.length === 0 ? (
            <div className="p-6 text-center text-sm text-muted-foreground">لا توجد تنبيهات</div>
          ) : notices.slice(0, 50).map(n => {
            const Icon = n.icon;
            return (
              <button
                key={n.key}
                onClick={() => { setOpen(false); navigate(n.path); }}
                className="w-full flex items-start gap-2 px-3 py-2 text-start border-b last:border-b-0"
              >
                <Icon size={14} className={`mt-0.5 shrink-0 ${n.tone === "danger" ? "text-destructive" : "text-amber-600"}`} />
                <span className="min-w-0">
                  <span className="block text-sm font-medium truncate">{n.text}</span>
                  {n.detail && <span className="block text-xs text-muted-foreground truncate ltr-nums">{n.detail}</span>}
                </span>
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Live clock + Arabic date (approved header design)
// ---------------------------------------------------------------------------
function HeaderClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);
  return (
    <div className="hidden md:flex flex-col items-start leading-tight select-none">
      <span className="text-[13px] font-semibold text-white ltr-nums" style={{ direction: "ltr" }}>
        {now.toLocaleTimeString("en-GB")}
      </span>
      <span className="text-[10px] text-white/55">
        {now.toLocaleDateString("ar", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
      </span>
    </div>
  );
}

// FX chips — live rates from the exchange-rates endpoint. The server serves an
// automatically-fetched market rate (falling back to the stored manual rate if
// the upstream is unavailable); `source` tells us which, so we can show an
// honest "live vs manual" dot. refetchInterval keeps a long-open tab current.
function FxChips() {
  const [visible, setVisible] = useState(() => window.matchMedia("(min-width: 80rem)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 80rem)");
    const update = () => setVisible(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const { data: rates } = useGetExchangeRates({
    query: { queryKey: getGetExchangeRatesQueryKey(), enabled: visible, refetchInterval: 30 * 60 * 1000, refetchOnWindowFocus: true },
  });
  // Diagnostics: header is "ready" once its own data (rates) has resolved.
  useEffect(() => { if (rates) pmark("dash:header"); }, [rates]);
  if (!visible || !rates) return null;
  const isLive = rates.source === "auto";
  const chip = (cur: string, val: unknown) => (
    <div className="flex items-center gap-1.5 leading-none select-none">
      <span className="text-[9.5px] font-bold tracking-wider text-secondary">{cur}</span>
      <span className="text-[12px] font-semibold text-white/85 ltr-nums" style={{ direction: "ltr" }}>₪ {Number(val ?? 0).toFixed(2)}</span>
    </div>
  );
  return (
    <div
      className="hidden xl:flex items-center gap-4"
      title={isLive ? "سعر صرف مباشر — يُحدَّث تلقائياً" : "سعر صرف يدوي (تعذّر الجلب التلقائي)"}
    >
      <span
        className={`w-1.5 h-1.5 rounded-full shrink-0 ${isLive ? "bg-secondary animate-pulse" : "bg-white/30"}`}
        aria-hidden
      />
      {chip("USD", rates?.usdToILS)}
      {chip("JOD", rates?.jodToILS)}
    </div>
  );
}

function UserChip() {
  const { user } = usePermissions();
  return (
    <div className="hidden sm:flex items-center gap-2.5 select-none">
      <div className="text-right leading-tight">
        <div className="text-[12px] font-semibold text-white">{user?.name || user?.username || "المستخدم"}</div>
        <div className="text-[9.5px] text-white/55 capitalize">{user?.role || ""}</div>
      </div>
      <div className="w-[30px] h-[30px] rounded-full flex items-center justify-center font-extrabold text-[12px]"
        style={{ background: "linear-gradient(135deg, hsl(158 62% 56%), hsl(158 66% 42%))", color: "hsl(158 60% 12%)" }}>
        {(user?.name || user?.username || "U").charAt(0)}
      </div>
    </div>
  );
}

const SEP = <div className="hidden md:block w-px h-[22px] bg-white/12" />;

export function HeaderBar({ onMenuClick }: { onMenuClick?: () => void }) {
  return (
    <header className="mx-3 mt-3 mb-1 h-[60px] shrink-0 rounded-2xl rv-bar ring-1 ring-white/5 shadow-lg flex items-center gap-4 px-3 sm:px-5">
      {onMenuClick && (
        <Button variant="ghost" size="sm" className="h-9 w-9 p-0 lg:hidden text-white" title="القائمة" onClick={onMenuClick}>
          <Menu size={16} aria-hidden="true" />
        </Button>
      )}
      <GlobalSearch />
      <div className="flex-1" />
      <HeaderClock />
      {SEP}
      <FxChips />
      {SEP}
      <NotificationsBell />
      <UserChip />
    </header>
  );
}
