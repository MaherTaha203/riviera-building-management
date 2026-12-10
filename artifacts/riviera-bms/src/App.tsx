import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { Suspense, lazy, useEffect } from "react";
import { getToken } from "./lib/auth";
import { RouteFallback } from "@/components/layout/RouteFallback";

const Login = lazy(() => import("@/pages/login"));
const AuthenticatedRoutes = lazy(() => import("./AuthenticatedRoutes"));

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

  if (token ? location === "/login" : location !== "/login") {
    return <RouteFallback />;
  }

  return <>{children}</>;
}

function Router() {
  return (
    <Suspense fallback={<RouteFallback />}>
      <Switch>
        <Route path="/login" component={Login} />
        <Route component={AuthenticatedRoutes} />
      </Switch>
    </Suspense>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
        <AuthGuard>
          <Router />
        </AuthGuard>
      </WouterRouter>
      <Toaster />
    </QueryClientProvider>
  );
}

export default App;
