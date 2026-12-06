import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PrintProvider } from "@/lib/print";
import { Suspense, lazy, useEffect } from "react";
import { getToken } from "./lib/auth";
import NotFound from "@/pages/not-found";
import { prefetchLimit, startRoutePrefetch, type ConnectionHints } from "./lib/route-prefetch";

// Components (eager — app shell + first paint)
import AppLayout from "@/components/layout/AppLayout";
import Login from "@/pages/login";

// Pages (lazy — each route ships as its own chunk, loaded on demand)
const Dashboard = lazy(() => import("@/pages/dashboard"));
const Units = lazy(() => import("@/pages/units"));
const Tenants = lazy(() => import("@/pages/tenants"));
const Contracts = lazy(() => import("@/pages/contracts"));
const ReceiptVouchers = lazy(() => import("@/pages/receipt-vouchers"));
const PaymentVouchers = lazy(() => import("@/pages/payment-vouchers"));
const CashFund = lazy(() => import("@/pages/cash-fund"));
const BankAccounts = lazy(() => import("@/pages/bank-accounts"));
const Cheques = lazy(() => import("@/pages/cheques"));
const Receivables = lazy(() => import("@/pages/receivables"));
const Arrears = lazy(() => import("@/pages/arrears"));
const Transfers = lazy(() => import("@/pages/transfers"));
const AccountStatements = lazy(() => import("@/pages/account-statements"));
const Documents = lazy(() => import("@/pages/documents"));
const Reports = lazy(() => import("@/pages/reports"));
const FinancialReports = lazy(() => import("@/pages/financial-reports"));
const AuditLog = lazy(() => import("@/pages/audit-log"));
const LedgerAudit = lazy(() => import("@/pages/ledger-audit"));
const FinancialPeriods = lazy(() => import("@/pages/financial-periods"));
const Settings = lazy(() => import("@/pages/settings"));

// Prefetch only common destinations, sequentially during idle time.
const routeImporters: Array<() => Promise<unknown>> = [
  () => import("@/pages/units"),
  () => import("@/pages/tenants"),
  () => import("@/pages/contracts"),
  () => import("@/pages/receipt-vouchers"),
  () => import("@/pages/payment-vouchers"),
  () => import("@/pages/cash-fund"),
  () => import("@/pages/bank-accounts"),
  () => import("@/pages/cheques"),
  () => import("@/pages/receivables"),
  () => import("@/pages/arrears"),
  () => import("@/pages/transfers"),
  () => import("@/pages/account-statements"),
  () => import("@/pages/documents"),
  () => import("@/pages/reports"),
  () => import("@/pages/financial-reports"),
  () => import("@/pages/audit-log"),
  () => import("@/pages/ledger-audit"),
  () => import("@/pages/financial-periods"),
  () => import("@/pages/settings"),
];

function RoutePrefetcher() {
  useEffect(() => {
    const hints = () => (navigator as Navigator & { connection?: ConnectionHints }).connection;
    const mobile = window.matchMedia("(max-width: 767px)").matches;
    return startRoutePrefetch(routeImporters, prefetchLimit(mobile,hints()), callback => {
      if (typeof requestIdleCallback === "function" && typeof cancelIdleCallback === "function") {
        const id=requestIdleCallback(callback);
        return () => cancelIdleCallback(id);
      }
      const id=setTimeout(callback,1200);
      return () => clearTimeout(id);
    }, () => document.visibilityState === "visible" && prefetchLimit(mobile,hints()) > 0);
  }, []);
  return null;
}

function RouteFallback() {
  return (
    <div className="flex items-center justify-center py-24 text-muted-foreground">
      <div className="animate-pulse text-sm">جاري التحميل...</div>
    </div>
  );
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      // Phase 2 — de-duplicate refetch-on-navigation storms. With staleTime:0
      // (the previous default) every remount refetched, so opening the
      // dashboard re-pulled the same large lists the header had just fetched.
      // A modest 30s window collapses those duplicates. This is SAFE for the
      // financial data only because every money-affecting write calls
      // invalidateFinancial() (see lib/invalidate.ts), so post-write data is
      // refreshed immediately regardless of this window.
      staleTime: 30_000,
    },
  },
});

function AuthGuard({ children }: { children: React.ReactNode }) {
  const [location, setLocation] = useLocation();
  const token = getToken();

  useEffect(() => {
    if (!token && location !== "/login") {
      setLocation("/login");
    } else if (token && location === "/login") {
      setLocation("/dashboard");
    }
  }, [token, location, setLocation]);

  if (!token && location !== "/login") {
    return null;
  }

  return <>{children}</>;
}

function RootRedirect() {
  const [, setLocation] = useLocation();
  useEffect(() => setLocation("/dashboard"), []);
  return null;
}

function Router() {
  return (
    <Switch>
      <Route path="/login" component={Login} />

      <Route>
        <AppLayout>
          <RoutePrefetcher />
          <Suspense fallback={<RouteFallback />}>
            <Switch>
              <Route path="/" component={RootRedirect} />
              <Route path="/dashboard" component={Dashboard} />
              <Route path="/units" component={Units} />
              <Route path="/tenants" component={Tenants} />
              <Route path="/contracts" component={Contracts} />
              <Route path="/receipt-vouchers" component={ReceiptVouchers} />
              <Route path="/payment-vouchers" component={PaymentVouchers} />
              <Route path="/cash-fund" component={CashFund} />
              <Route path="/bank-accounts" component={BankAccounts} />
              <Route path="/cheques" component={Cheques} />
              <Route path="/receivables" component={Receivables} />
              <Route path="/arrears" component={Arrears} />
              <Route path="/transfers" component={Transfers} />
              <Route path="/account-statements" component={AccountStatements} />
              <Route path="/documents" component={Documents} />
              <Route path="/reports" component={Reports} />
              <Route path="/financial-reports" component={FinancialReports} />
              <Route path="/audit-log" component={AuditLog} />
              <Route path="/ledger-audit" component={LedgerAudit} />
              <Route path="/financial-periods" component={FinancialPeriods} />
              <Route path="/settings" component={Settings} />
              <Route component={NotFound} />
            </Switch>
          </Suspense>
        </AppLayout>
      </Route>
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <PrintProvider>
          <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
            <AuthGuard>
              <Router />
            </AuthGuard>
          </WouterRouter>
          <Toaster />
        </PrintProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
