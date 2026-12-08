import assert from "node:assert/strict";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { invalidateFinancial, invalidateApiPaths } from "../src/lib/invalidate.ts";

const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
const financial = [
 ["/api/dashboard/summary"], ["/api/dashboard/recent-activity"], ["/api/dashboard/latest-receipts"], ["/api/dashboard/notices"],
 ["/api/receipt-vouchers", {tenantId:7}], ["/api/receipt-vouchers/2"], ["/api/payment-vouchers"], ["/api/payment-vouchers/2"],
 ["/api/cash-fund"], ["/api/cash-fund/transactions"], ["/api/bank-accounts/2"], ["/api/cheques/legacy-unlinked"],
 ["/api/cheques?type=incoming"], ["/api/tenants/7"], ["/api/contracts/5/payment-plans"], ["/api/contracts/charge-schedule", {contractId:5}],
 ["/api/units/2"], ["/api/account-statements", {tenantId:7}], ["/api/audit-log"], ["/api/rent-charges/8/adjustments"],
 ["/api/rent-charges/late-fees/preview"], ["/api/rent-charges/summary"], ["/api/transfers"], ["/api/ledger/accounts"], ["/api/ledger/reconcile"],
 ["/api/financial-periods/4/closing-preview"], ["/api/notices"], ["/api/reports/trial-balance"], ["/api/reports/income-statement"],
 ["/api/reports/balance-sheet"], ["/api/reports/aging"], ["/api/reports/account-ledger"], ["/api/reports/audit-trail"], ["/api/reports/corrections"]
];
const unrelated = [["/api/settings"], ["/api/documents"], ["/api/contracts-archive"], ["local"], [42]];
for (const key of [...financial,...unrelated]) qc.setQueryData(key, 100);
let balance=100, calls=0;
const activeKey = ["/api/reports/trial-balance"];
const options={queryKey:activeKey,queryFn:async()=>{calls++;return balance;}};
const observer=new QueryObserver(qc,options);
const unsubscribe=observer.subscribe(()=>{});
try {
  balance=120;
  await invalidateFinancial(qc);
  assert.equal(qc.getQueryData(activeKey),120);
  assert.equal(calls,1,"active report refreshed once");
  for(const key of financial.filter(k=>k!==activeKey && k[0]!==activeKey[0])){
    assert.equal(qc.getQueryState(key).isInvalidated,true,JSON.stringify(key));
  }
  for(const key of unrelated) assert.equal(qc.getQueryState(key).isInvalidated,false);
  const inactive=financial.find(k=>k[0]==="/api/contracts/5/payment-plans");
  assert.equal(qc.getQueryData(inactive),100,"inactive query does not fetch eagerly");
  assert.equal(await qc.fetchQuery({queryKey:inactive,queryFn:async()=>120}),120,"reopened detail reads fresh server data");
  await invalidateApiPaths(qc,["/api/documents"]);
  assert.equal(qc.getQueryState(["/api/documents"]).isInvalidated,true);
  assert.equal(qc.getQueryState(["/api/settings"]).isInvalidated,false);
  console.log("PASS E01: "+financial.length+" financial paths, active refresh, inactive reopen, unrelated cache isolation");
} finally { unsubscribe(); qc.clear(); }
