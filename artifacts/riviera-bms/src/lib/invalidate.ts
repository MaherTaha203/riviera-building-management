import type { QueryClient } from "@tanstack/react-query";

// Match the first query-key segment as an API path, not as a raw string
// prefix: /api/contracts/12 is related; /api/contracts-archive is not.
// Generated list keys may also carry a separate parameter object.
const FINANCIAL_ROOTS = [
  "/api/dashboard", "/api/receipt-vouchers", "/api/payment-vouchers",
  "/api/cash-fund", "/api/bank-accounts", "/api/cheques", "/api/tenants",
  "/api/contracts", "/api/units", "/api/account-statements", "/api/audit-log",
  "/api/rent-charges", "/api/transfers", "/api/ledger", "/api/financial-periods",
  "/api/notices", "/api/reports",
] as const;

export function invalidateApiPaths(qc: QueryClient, roots: readonly string[]): Promise<void> {
  return qc.invalidateQueries({
    predicate: query => {
      const key = query.queryKey[0];
      if (typeof key !== "string") return false;
      const path = key.split("?")[0];
      return roots.some(root => path === root || path.startsWith(root + "/"));
    },
  });
}

// A single pass marks inactive details stale and refreshes mounted views.
// Never fetch every inactive report or duplicate the same query invalidation.
export function invalidateFinancial(qc: QueryClient): Promise<void> {
  return invalidateApiPaths(qc, FINANCIAL_ROOTS);
}
