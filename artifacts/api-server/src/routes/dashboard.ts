import {scopedReceiptVoided} from "../lib/scopedReceiptVoided";
import { Router } from "express";
import { db, unitsTable, tenantsTable, contractsTable, receiptVouchersTable, paymentVouchersTable, chequesTable, bankAccountsTable, auditLogTable, chargeAdjustmentsTable, rentChargesTable, financialMovementsTable, accountsTable, contractPaymentPlansTable, receiptContractSettlementsTable } from "@workspace/db";
import { desc, and, eq, lte, gte, inArray, ne } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { authMiddleware } from "../lib/auth";
import { smark } from "../lib/diag";
import { cashBalanceILS, resolveBankBalances } from "../lib/accounts";
import { computeNotices } from "../lib/notices";
import { listContracts } from "../lib/listQueries";

const router = Router();

router.get("/dashboard/summary", authMiddleware, async (_req, res): Promise<void> => {
  smark("summary_start");
  const now = new Date();
  const asOf = now.toISOString().slice(0,10);
  const firstOfMonth = asOf.slice(0,7)+"-01";
  const previousMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth()-1, 1)).toISOString().slice(0,10);
  const dayAhead = (days: number) => new Date(now.getTime()+days*86400000).toISOString().slice(0,10);
  // Accounting posting date, not bank-confirmed settlement date; reversals reduce their original category.
  const m = financialMovementsTable;
  const originalDirection = sql`coalesce((select o.direction from financial_movements o where o.id=${m.reversesId}),${m.direction})`;
  const signed = sql`case when ${m.direction}='credit' then ${m.amountILS} else -${m.amountILS} end`;
  const received = (condition: ReturnType<typeof sql>) => sql<string>`coalesce(sum(${signed}) filter (where (${condition}) and (${m.sourceType}='receipt' or (${m.sourceType}='cheque' and ${originalDirection}='credit'))),0)`;
  const paid = (condition: ReturnType<typeof sql>) => sql<string>`coalesce(sum(-(${signed})) filter (where (${condition}) and (${m.sourceType}='payment' or (${m.sourceType}='cheque' and ${originalDirection}='debit'))),0)`;

  // Phase 3 — same result, fewer round-trips. Conditional aggregation collapses
  // the previous 12 sequential single-value queries into 7 one-per-table
  // aggregates, run in parallel (7 < pool max 10, so no exhaustion). On Neon
  // this turns ~12 serial network round-trips into effectively one wave.
  const [units, tenants, contracts, receipts, payments, cheques, banks] = await Promise.all([
    db.select({
      total: sql<number>`count(*)`,
      occupied: sql<number>`count(*) filter (where status = 'occupied')`,
      vacant: sql<number>`count(*) filter (where status = 'vacant')`,
    }).from(unitsTable),
    db.select({ count: sql<number>`count(*)` }).from(tenantsTable),
    listContracts().then(rows=>rows.filter(c=>c.status==="active")),
    db.select({ cash: sql<number>`coalesce(sum(amount_ils) filter (where payment_method = 'cash'), 0)` }).from(receiptVouchersTable).where(sql`not (${scopedReceiptVoided})`),
    db.select({ cash: sql<number>`coalesce(sum(amount_ils) filter (where payment_method = 'cash'), 0)` }).from(paymentVouchersTable),
    db.select({
      pending: sql<number>`count(*) filter (where status in ('pending', 'deposited'))`,
      incoming: sql<number>`coalesce(sum(amount_ils) filter (where type = 'incoming' and status in ('pending', 'deposited')), 0)`,
      outgoing: sql<number>`coalesce(sum(amount_ils) filter (where type = 'outgoing' and status in ('pending', 'deposited')), 0)`,
    }).from(chequesTable),
    db.select({ id: bankAccountsTable.id, balanceILS: bankAccountsTable.balanceILS }).from(bankAccountsTable),
  ]);
  const legacyCashBalance = Number(receipts[0]?.cash ?? 0) - Number(payments[0]?.cash ?? 0);
  // Authoritative balances (same source as the Cash Fund / Bank Accounts
  // pages): the ledger projection once populated, else the legacy figure. Using
  // the raw legacy sums here would under-report both the moment any
  // account-to-account transfer is recorded, since a transfer only ever posts
  // to the ledger mirror — never to the legacy cash/bank sums above.
  const [cashBalance, bankBalances] = await Promise.all([
    cashBalanceILS(db, legacyCashBalance),
    resolveBankBalances(db, banks),
  ]);
  const totalBankBalance = [...bankBalances.values()].reduce((s, v) => s + v, 0);
  // Full contractual value, independent of charge generation and collections.
  const activeContractTotalILS = contracts.reduce((sum, c) => sum + Math.round((c.manualPaymentSchedule?.totalILS??c.displaySchedule.totalILS)*100),0)/100;
  const activeContractAdjustmentsILS = contracts.reduce((sum,c)=>sum+Math.round(Number(c.adjustmentsILS??0)*100),0)/100;
  const activeContractNetTotalILS = Math.round((activeContractTotalILS+activeContractAdjustmentsILS)*100)/100;
  const contractualSum=(key:"remainingContractILS"|"remainingYearILS")=>contracts.some(c=>c.contractualBalance[key]===null)?null:contracts.reduce((sum,c)=>sum+Math.round(c.contractualBalance[key]!*100),0)/100;
  const activeContractRemainingILS=contractualSum("remainingContractILS");
  const activeContractYearRemainingILS=contractualSum("remainingYearILS");
  const activeContractReviewCount=contracts.filter(c=>c.contractualBalance.needsReview).length;
  const pendingIncomingChequesILS = Number(cheques[0]?.incoming ?? 0);
  const pendingOutgoingChequesILS = Number(cheques[0]?.outgoing ?? 0);
  const pendingChequesTotalILS = Math.round((pendingIncomingChequesILS + pendingOutgoingChequesILS) * 100) / 100;

  // Receivables. The dashboard previously reported cash, banks, cheques and
  // the month's collections but nothing at all about what tenants owe — the
  // one number a landlord opens this screen for. Both figures come from the
  // aging report via computeNotices, the same source the arrears page and the
  // bell use, so the headline can never disagree with the page it links to.
  const [notices, flow, future, dueRent] = await Promise.all([
    computeNotices(db, { expiryHorizonDays: 60 }),
    db.select({
      currentReceipts: received(sql`${m.txnDate} >= ${firstOfMonth}`),
      currentPayments: paid(sql`${m.txnDate} >= ${firstOfMonth}`),
      previousReceipts: received(sql`${m.txnDate} < ${firstOfMonth}`),
      previousPayments: paid(sql`${m.txnDate} < ${firstOfMonth}`),
    }).from(m).innerJoin(accountsTable,eq(accountsTable.id,m.accountId)).where(and(eq(m.status,"posted"),inArray(accountsTable.kind,["cash","bank"]),inArray(m.sourceType,["receipt","payment","cheque"]),gte(m.txnDate,previousMonth),lte(m.txnDate,asOf))),
    db.select({
      next7: sql<string>`coalesce(sum(${rentChargesTable.amountILS}-${rentChargesTable.allocatedILS}) filter (where ${rentChargesTable.dueDate} <= ${dayAhead(7)}),0)`,
      next30: sql<string>`coalesce(sum(${rentChargesTable.amountILS}-${rentChargesTable.allocatedILS}),0)`,
    }).from(rentChargesTable).where(and(ne(rentChargesTable.status,'cancelled'),eq(rentChargesTable.kind,'rent'),sql`${rentChargesTable.amountILS}>${rentChargesTable.allocatedILS}`,sql`${rentChargesTable.dueDate}>${asOf}`,lte(rentChargesTable.dueDate,dayAhead(30)))),
    db.select({
      due: sql<string>`coalesce(sum(${rentChargesTable.amountILS}),0)`,
      paid: sql<string>`coalesce(sum(${rentChargesTable.allocatedILS}),0)`,
    }).from(rentChargesTable).where(and(ne(rentChargesTable.status,"cancelled"),eq(rentChargesTable.kind,"rent"),lte(rentChargesTable.dueDate,asOf))),
  ]);
  const unaccruedILS = Math.round(notices.contractsMissingCharges.reduce((s, c) => s + c.missingILS, 0) * 100) / 100;
  const overAccruedILS = Math.round(notices.contractsOverAccrued.reduce((s, c) => s + c.excessILS, 0) * 100) / 100;
  smark("summary_computed");

  res.json({
    totalUnits: Number(units[0]?.total ?? 0),
    occupiedUnits: Number(units[0]?.occupied ?? 0),
    vacantUnits: Number(units[0]?.vacant ?? 0),
    totalTenants: Number(tenants[0]?.count ?? 0),
    activeContracts: contracts.length,
    expiringContractsSoon: notices.expiringContracts.filter(c=>c.daysToExpiry<=30).length,
    expiringContractsNext60: notices.expiringContracts.length,
    expiredActiveContracts: contracts.filter(c=>c.endDate<asOf).length,
    asOf, ledgerFlowAvailable: true,
    dueRentILS: Number(dueRent[0]?.due ?? 0),
    allocatedDueRentILS: Number(dueRent[0]?.paid ?? 0),
    previousMonthReceiptsILS: Number(flow[0]?.previousReceipts ?? 0),
    previousMonthPaymentsILS: Number(flow[0]?.previousPayments ?? 0),
    dueNext7ILS: Number(future[0]?.next7 ?? 0),
    dueNext30ILS: Number(future[0]?.next30 ?? 0),
    currentReceivableILS: notices.receivables.currentILS,
    overdueTenantsCount: notices.counts.overdue,
    activeContractTotalILS,
    activeContractAdjustmentsILS,
    activeContractNetTotalILS,
    activeContractRemainingILS,activeContractYearRemainingILS,activeContractReviewCount,
    pendingIncomingChequesILS,
    pendingOutgoingChequesILS,
    pendingChequesTotalILS,
    monthlyReceiptsILS: Number(flow[0]?.currentReceipts ?? 0),
    monthlyPaymentsILS: Number(flow[0]?.currentPayments ?? 0),
    cashBalanceILS: cashBalance,
    totalBankBalanceILS: totalBankBalance,
    pendingCheques: Number(cheques[0]?.pending ?? 0),
    totalReceivableILS: notices.receivables.totalILS,
    overdueReceivableILS: notices.receivables.overdueILS,
    // Rent that elapsed periods of active contracts should have accrued but
    // never did. Not a receivable — nothing is owed until a charge exists —
    // which is exactly why it has to be shown separately rather than folded
    // into the figure above or left invisible.
    unaccruedRentILS: unaccruedILS,
    // The mirror image: rent charged beyond what those periods cost. It
    // overstates receivables, so it belongs next to them rather than buried.
    overAccruedRentILS: overAccruedILS,
  });
});

router.get("/dashboard/recent-activity", authMiddleware, async (_req, res): Promise<void> => {
  smark("activity_start");
  const entries = await db.select().from(auditLogTable).orderBy(sql`created_at desc`).limit(15);
  smark("activity_queried");
  res.json(entries.map(e => ({
    id: e.id,
    type: e.action,
    description: `${e.action} ${e.entityType}${e.entityId ? ` #${e.entityId}` : ""}`,
    entityId: e.entityId,
    entityType: e.entityType,
    createdAt: e.createdAt,
  })));
});

// Phase 3 — lightweight "latest 5 receipts" for the dashboard. Previously the
// dashboard pulled the ENTIRE receipt-vouchers list (~620KB, plus tenant/
// contract/unit denormalization) just to render five rows. This returns only
// the columns the dashboard shows, from one small ORDER BY ... LIMIT 5 query.
// (At current volumes the sort is trivial; add an index on (date desc, id desc)
// if the table grows large — that would need a schema migration.)
router.get("/dashboard/latest-receipts", authMiddleware, async (_req, res): Promise<void> => {
  const rows = await db
    .select({
      id: receiptVouchersTable.id,
      voucherNumber: receiptVouchersTable.voucherNumber,
      date: receiptVouchersTable.date,
      payerName: receiptVouchersTable.payerName,
      amountILS: sql<string>`coalesce(${receiptContractSettlementsTable.bookedAppliedILS}+${receiptContractSettlementsTable.unallocatedBookedILS},${receiptVouchersTable.amountILS})`,
      paymentMethod: receiptVouchersTable.paymentMethod,
      // Settle-on-clear: surfaced so this widget doesn't read as money already
      // received for a cheque that's still pending collection.
      chequeStatus: chequesTable.status,
    })
    .from(receiptVouchersTable)
    .leftJoin(chequesTable, eq(chequesTable.receiptVoucherId, receiptVouchersTable.id))
    .leftJoin(receiptContractSettlementsTable,eq(receiptContractSettlementsTable.receiptVoucherId,receiptVouchersTable.id))
    .where(sql`not (${scopedReceiptVoided})`)
    .orderBy(desc(receiptVouchersTable.date), desc(receiptVouchersTable.id))
    .limit(5);
  res.json(rows.map(r => ({ ...r, amountILS: Number(r.amountILS) })));
});

// Server-computed "attention" items for the header bell + dashboard rail.
// Previously the client pulled the ENTIRE contracts, cheques and tenants lists
// on every page just to derive these few items; this returns only the items.
//
// Overdue tenants and expiring contracts now come from computeNotices — the
// same aging-based source the arrears page uses — instead of being derived
// here a second way. The old test was `tenants.balance < 0`, but that column
// is only ever incremented by receipts and never touched by rent-charge
// generation: it counts money collected, not what is owed. So generating a
// charge could not produce a notice at all, and a tenant charged 171,000 who
// had paid 10,000 sat at +10,000 and raised nothing while owing 161,000. Two
// implementations of "overdue" that disagreed is one too many.
router.get("/dashboard/notices", authMiddleware, async (_req, res): Promise<void> => {
  const in7 = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];

  const [notices, dueCheques, bouncedCheques] = await Promise.all([
    computeNotices(db, { expiryHorizonDays: 30 }),
    db.select({ id: chequesTable.id, num: chequesTable.chequeNumber, date: chequesTable.dueDate, name: chequesTable.drawerName })
      .from(chequesTable)
      .where(and(eq(chequesTable.status, "pending"), lte(chequesTable.dueDate, in7))),
    db.select({ id: chequesTable.id, num: chequesTable.chequeNumber, name: chequesTable.drawerName })
      .from(chequesTable)
      .where(eq(chequesTable.status, "bounced")),
  ]);

  res.json([
    ...notices.expiringContracts.map(c => ({ kind: "contract_expiring", refId: c.contractId, num: c.contractNumber, name: c.tenantName ?? "", date: c.endDate })),
    ...dueCheques.map(c => ({ kind: "cheque_due", refId: c.id, num: c.num, name: c.name, date: c.date })),
    ...bouncedCheques.map(c => ({ kind: "cheque_bounced", refId: c.id, num: c.num, name: c.name })),
    // amount is the past-due slice, not the whole outstanding: a charge that is
    // merely not yet due is not something to chase anyone about.
    ...notices.overdueTenants.map(t => ({ kind: "tenant_overdue", refId: t.tenantId, name: t.tenantName ?? "", amount: t.overdueILS })),
    ...notices.contractsMissingCharges.map(c => ({ kind: "charges_missing", refId: c.contractId, num: c.contractNumber, name: c.tenantName ?? "", amount: c.missingILS })),
    // The opposite error, and the one that silently overstates what a tenant
    // owes: a charge asking for more than its period costs — typically a stale
    // rent left on an already-generated charge after the contract was
    // corrected. amount is how much too much has been charged.
    ...notices.contractsOverAccrued.map(c => ({ kind: "charges_over", refId: c.contractId, num: c.contractNumber, name: c.tenantName ?? "", amount: c.excessILS })),
  ]);
});

export default router;
