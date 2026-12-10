import { Router } from "express";
import { db, receiptVouchersTable, paymentVouchersTable, tenantsTable, chequesTable, rentChargesTable, chargeAdjustmentsTable, installmentChequeLinksTable, financialMovementsTable, accountsTable, receiptContractSettlementsTable } from "@workspace/db";
import { readReport, validateReportDates } from "../lib/reportRead";
import { eq, lte, ne, and, asc, sql, type SQL } from "drizzle-orm";
import { authMiddleware } from "../lib/auth";

const router = Router();

// ---------------------------------------------------------------------------
// This endpoint serves two genuinely different documents, and conflating them
// is what made it wrong:
//
//   · Filtered by tenant or contract → a RECEIVABLE statement. Debit is what
//     the tenant was charged, credit is what they paid, and the balance is what
//     they still owe. `basis: "receivable"`.
//   · Unfiltered (whole building)    → a CASH journal. Credit is money in,
//     debit is money out, and the balance is net cash. `basis: "cash"`.
//
// Until now the tenant view carried no rent charges at all — only receipts —
// so it had credits and no debits, and its "balance" was simply the running
// total of money received. A tenant charged 171,000 who had paid 10,000 read as
// "+10,000" on the one document that gets printed and handed over, when he in
// fact owed 161,000: off by the whole 171,000, with the sign inverted in
// meaning. Rent charges are now debit rows in that view, and its balance is
// Σ(debit − credit) — the amount owed.
//
// Accruals stay out of the whole-building view on purpose: that document is a
// cash journal, and mixing non-cash accruals into it would corrupt its balance
// exactly as building-level expenses corrupt a single tenant's (see below).
// ---------------------------------------------------------------------------

router.get("/account-statements", authMiddleware, validateReportDates, async (req, res): Promise<void> => {
  const { tenantId: tenant, contractId: contract } = req.query;
  for (const value of [tenant, contract]) {
    if (value !== undefined && (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || Number(value) > 2147483647)) {
      res.status(400).json({ error: "معرّف المستأجر أو العقد غير صحيح" });
      return;
    }
  }
  const tenantId = tenant ? Number(tenant) : null;
  const contractId = contract ? Number(contract) : null;
  const from = req.query.from as string | undefined;
  const to = req.query.to as string | undefined;
  res.json(await readReport(tx => statement(tx, tenantId, contractId, from, to)));
});

async function statement(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  tenantId: number | null, contractId: number | null, from?: string, to?: string,
) {
  /** A tenant/contract view is a receivable statement; the building view is a cash journal. */
  const isReceivable = tenantId != null || contractId != null;

  // Linked cheque status per voucher — a cheque-method voucher's credit/debit
  // only becomes real once its linked cheque actually clears (settle-on-clear
  // redesign); while pending/bounced it shows zeroed with a status badge
  // instead ("قيد التحصيل") and the receivable/payable stays open.
  type RowEntry = {
    date: string;
    credit: number;
    debit: number;
    description: string;
    referenceType: string;
    referenceId: number;
    chargeId?: number;
    chequeStatus: string | null;
  };
  const rows: RowEntry[] = [];

  // `from` is deliberately NOT pushed into these queries: everything before it
  // is needed to compute a real opening balance (it used to be hardcoded to 0,
  // so any date-filtered statement silently dropped the history that gave the
  // period its starting point). Rows are partitioned by `from` below instead.
  const receiptConds: SQL[] = [];
  if (tenantId) receiptConds.push(eq(receiptVouchersTable.tenantId, tenantId));
  if (contractId) receiptConds.push(eq(receiptVouchersTable.contractId, contractId));
  receiptConds.push(sql`not exists(select 1 from ${installmentChequeLinksTable} il where il.cheque_id=${chequesTable.id}) and not exists(select 1 from receipt_contract_settlements s where s.receipt_voucher_id=${receiptVouchersTable.id} and ${receiptVouchersTable.paymentMethod} in ('cash','bank_transfer'))`);
  const effectiveDate = sql<string>`case when ${receiptVouchersTable.paymentMethod} = 'cheque' and ${chequesTable.status} = 'cleared' then ${chequesTable.dueDate} else ${receiptVouchersTable.date} end`;
  if (to) receiptConds.push(lte(effectiveDate, to));
  const receipts = await tx.select({ voucher: receiptVouchersTable, effectiveDate, status: chequesTable.status, settlement:receiptContractSettlementsTable })
    .from(receiptVouchersTable)
    .leftJoin(chequesTable, eq(chequesTable.receiptVoucherId, receiptVouchersTable.id))
    .leftJoin(receiptContractSettlementsTable,eq(receiptContractSettlementsTable.receiptVoucherId,receiptVouchersTable.id))
    .where(and(...receiptConds));

  for (const { voucher: v, effectiveDate: date, status, settlement } of receipts) {
    const chequeStatus = v.paymentMethod === "cheque" ? status ?? "pending" : null;
    const settled = chequeStatus == null || chequeStatus === "cleared";
    rows.push({
      date,
      credit: settled ? isReceivable&&settlement?Number(settlement.settlementILS)+Number(settlement.unallocatedBookedILS):Number(v.amountILS) : 0,
      debit: 0,
      description: `${v.voucherNumber} - ${v.payerName}`,
      referenceType: "receipt_voucher",
      referenceId: v.id,
      chequeStatus,
    });
  }

  // For explicitly linked cheques, the ledger contains immutable actual-date
  // collection and return events, including reversed attempts. Never infer
  // their historical balance from today's cheque status or original due date.
  const eventConds:SQL[]=[eq(financialMovementsTable.sourceType,"cheque"),eq(financialMovementsTable.status,"posted"),isReceivable?eq(accountsTable.code,"1100"):eq(accountsTable.kind,"bank")];
  if(tenantId)eventConds.push(eq(receiptVouchersTable.tenantId,tenantId));
  if(contractId)eventConds.push(eq(receiptVouchersTable.contractId,contractId));
  if(to)eventConds.push(lte(financialMovementsTable.txnDate,to));
  const history=await tx.select({receiptId:receiptVouchersTable.id,voucherNumber:receiptVouchersTable.voucherNumber,payerName:receiptVouchersTable.payerName,date:financialMovementsTable.txnDate,direction:financialMovementsTable.direction,amount:financialMovementsTable.amountILS,reversesId:financialMovementsTable.reversesId}).from(financialMovementsTable)
    .innerJoin(accountsTable,eq(accountsTable.id,financialMovementsTable.accountId))
    .innerJoin(chequesTable,eq(chequesTable.id,financialMovementsTable.sourceId))
    .innerJoin(installmentChequeLinksTable,eq(installmentChequeLinksTable.chequeId,chequesTable.id))
    .innerJoin(receiptVouchersTable,eq(receiptVouchersTable.id,chequesTable.receiptVoucherId))
    .where(and(...eventConds)).orderBy(asc(financialMovementsTable.id));
  for(const h of history){
    const collection=isReceivable?h.direction==="debit":h.direction==="credit";
    rows.push({date:h.date,credit:collection?Number(h.amount):0,debit:collection?0:Number(h.amount),description:`${h.voucherNumber} - ${h.payerName} - ${collection?"تحصيل الشيك":"ارتجاع الشيك"}`,referenceType:"receipt_voucher",referenceId:h.receiptId,chequeStatus:collection?"cleared":"bounced"});
  }

  const directConds:SQL[]=[eq(financialMovementsTable.sourceType,"receipt"),eq(financialMovementsTable.status,"posted"),isReceivable?eq(accountsTable.code,"1100"):sql`${accountsTable.kind} in ('cash','bank')`,sql`${receiptVouchersTable.paymentMethod} in ('cash','bank_transfer')`];
  if(tenantId)directConds.push(eq(receiptVouchersTable.tenantId,tenantId));
  if(contractId)directConds.push(eq(receiptVouchersTable.contractId,contractId));
  if(to)directConds.push(lte(financialMovementsTable.txnDate,to));
  const direct=await tx.select({id:receiptVouchersTable.id,number:receiptVouchersTable.voucherNumber,payer:receiptVouchersTable.payerName,date:financialMovementsTable.txnDate,direction:financialMovementsTable.direction,amount:financialMovementsTable.amountILS,key:financialMovementsTable.idempotencyKey,reversesId:financialMovementsTable.reversesId,reference:financialMovementsTable.reference}).from(financialMovementsTable)
   .innerJoin(accountsTable,eq(accountsTable.id,financialMovementsTable.accountId))
   .innerJoin(receiptVouchersTable,eq(receiptVouchersTable.id,financialMovementsTable.sourceId))
   .innerJoin(receiptContractSettlementsTable,eq(receiptContractSettlementsTable.receiptVoucherId,receiptVouchersTable.id))
   .where(and(...directConds)).orderBy(asc(financialMovementsTable.id));
  for(const d of direct){const collection=isReceivable?d.direction==="debit":d.direction==="credit";rows.push({date:d.date,credit:collection?Number(d.amount):0,debit:collection?0:Number(d.amount),description:d.number+" - "+d.payer+(d.reference==="credit application"?" - تسوية فرق العملة":collection?"":" - عكس سند القبض"),referenceType:"receipt_voucher",referenceId:d.id,chequeStatus:null});}
  // Rent charges (debit entries): the accrual that makes the rent a debt on the
  // tenant, whatever they paid before or after it was generated. A cancelled
  // charge is excluded — its ledger accrual is reversed, so it is no longer a
  // debt. Only in the receivable view; see the header note.
  if (isReceivable) {
    const chargeConds: SQL[] = [ne(rentChargesTable.status, "cancelled")];
    if (tenantId) chargeConds.push(eq(rentChargesTable.tenantId, tenantId));
    if (contractId) chargeConds.push(eq(rentChargesTable.contractId, contractId));
    if (to) chargeConds.push(lte(rentChargesTable.dueDate, to));

    const charges = await tx
      .select({charge:rentChargesTable, originalILS:sql<string>`(${rentChargesTable.amountILS} - coalesce((select sum(a.delta_ils) from ${chargeAdjustmentsTable} a where a.charge_id="rent_charges"."id"),0))`})
      .from(rentChargesTable)
      .where(and(...chargeConds))
      .orderBy(rentChargesTable.dueDate, rentChargesTable.id);

    for (const {charge:c,originalILS} of charges) {
      const label = c.kind === "late_fee" ? "رسوم تأخير" : "استحقاق إيجار";
      rows.push({
        date: c.dueDate,
        credit: 0,
        debit: Number(originalILS),
        description: `${label} ${c.periodStart} — ${c.periodEnd}`,
        referenceType: "rent_charge",
        referenceId: c.id,
        chequeStatus: null,
      });
    }
  }

  // Approved dated financial adjustments are separate rows, not receipts.
  // The base charge above remains its original value even in historical views.
  if(isReceivable){
    const conds:SQL[]=[ne(rentChargesTable.status,"cancelled")];
    if(tenantId)conds.push(eq(rentChargesTable.tenantId,tenantId));
    if(contractId)conds.push(eq(rentChargesTable.contractId,contractId));
    if(to)conds.push(lte(chargeAdjustmentsTable.effectiveDate,to));
    const adjustments=await tx.select({event:chargeAdjustmentsTable,kind:rentChargesTable.kind})
      .from(chargeAdjustmentsTable).innerJoin(rentChargesTable,eq(rentChargesTable.id,chargeAdjustmentsTable.chargeId)).where(and(...conds));
    for(const {event,kind} of adjustments){
      const delta=Number(event.deltaILS);
      rows.push({date:event.effectiveDate,credit:Math.max(0,-delta),debit:Math.max(0,delta),
        description:(delta<0?"خصم مالي":"إضافة مالية")+(kind==="late_fee"?" — رسوم تأخير":" — إيجار")+" — "+event.reason,
        referenceType:"charge_adjustment",referenceId:event.id,chargeId:event.chargeId,chequeStatus:null});
    }
  }

  // Payment vouchers (debit entries): these are building-level expenses with no
  // tenant/contract linkage at all (paymentVouchersTable has no tenantId column).
  // They only belong in the whole-building statement — mixing them into a
  // specific tenant's or contract's statement would debit that tenant for
  // expenses that have nothing to do with them and corrupt their running
  // balance. Include them ONLY when no tenant/contract filter narrows the view.
  if (!isReceivable) {
    const paymentConds: SQL[] = [];
    const effectiveDate = sql<string>`case when ${paymentVouchersTable.paymentMethod} = 'cheque' and ${chequesTable.status} = 'cleared' then ${chequesTable.dueDate} else ${paymentVouchersTable.date} end`;
    if (to) paymentConds.push(lte(effectiveDate, to));
    const payments = await tx.select({ voucher: paymentVouchersTable, effectiveDate, status: chequesTable.status })
      .from(paymentVouchersTable)
      .leftJoin(chequesTable, eq(chequesTable.paymentVoucherId, paymentVouchersTable.id))
      .where(and(...paymentConds));

    for (const { voucher: v, effectiveDate: date, status } of payments) {
      const chequeStatus = v.paymentMethod === "cheque" ? status ?? "pending" : null;
      const settled = chequeStatus == null || chequeStatus === "cleared";
      rows.push({
        date,
        debit: settled ? Number(v.amountILS) : 0,
        credit: 0,
        description: `${v.voucherNumber} - ${v.beneficiaryName}`,
        referenceType: "payment_voucher",
        referenceId: v.id,
        chequeStatus,
      });
    }
  }

  // Chronological; same-date entries are ordered by kind then id so the
  // sequence is deterministic. A period's charge is shown before the receipts
  // that settle it when both fall on the same day, which is the order the money
  // actually happens in.
  const kindRank: Record<string, number> = { rent_charge: 0, charge_adjustment: 1, receipt_voucher: 2, payment_voucher: 3 };
  rows.sort((a, b) => {
    const byDate = a.date.localeCompare(b.date);
    if (byDate !== 0) return byDate;
    const byKind = (kindRank[a.referenceType] ?? 9) - (kindRank[b.referenceType] ?? 9);
    if (byKind !== 0) return byKind;
    return a.referenceId - b.referenceId;
  });

  // Receivable basis: debit raises what the tenant owes, credit settles it, so
  // the balance is Σ(debit − credit). Cash basis: credit is money in, debit is
  // money out, so it is Σ(credit − debit). Same rows, opposite question.
  const signedDelta = (r: RowEntry): number => (isReceivable ? r.debit - r.credit : r.credit - r.debit);

  // Anything dated before `from` forms the opening balance instead of appearing
  // as a row, so a date-filtered statement still starts from the truth.
  const before = from ? rows.filter(r => r.date < from) : [];
  const within = from ? rows.filter(r => r.date >= from) : rows;

  const openingBalance = Number(before.reduce((s, r) => s + signedDelta(r), 0).toFixed(2));

  let balance = openingBalance;
  const entries = within.map((row, i) => {
    balance = Number((balance + signedDelta(row)).toFixed(2));
    return { id: i + 1, ...row, balance };
  });

  const totalCredit = Number(within.reduce((s, e) => s + e.credit, 0).toFixed(2));
  const totalDebit = Number(within.reduce((s, e) => s + e.debit, 0).toFixed(2));

  let tenantName: string | null = null;
  if (tenantId) {
    const [t] = await tx
      .select({ name: tenantsTable.name })
      .from(tenantsTable)
      .where(eq(tenantsTable.id, tenantId));
    tenantName = t?.name ?? null;
  }

  return {
    tenantId,
    tenantName,
    // Tells the client which question the balance column answers, so it can
    // label and colour it correctly instead of guessing from the sign.
    basis: isReceivable ? "receivable" : "cash",
    entries,
    openingBalance,
    closingBalance: balance,
    totalDebit,
    totalCredit,
  };
}

export default router;
