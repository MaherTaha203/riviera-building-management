import { pgTable, serial, integer, text, numeric, date, timestamp, index, check, foreignKey, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { chequesTable } from "./cheques";
import { contractPaymentInstallmentsTable } from "./contractPaymentPlans";
import { contractsTable } from "./contracts";
import { receiptVouchersTable } from "./receiptVouchers";
import { usersTable } from "./users";
import { bankAccountsTable } from "./bankAccounts";

// Explicit association, independent of cheque collection. One cheque cannot
// belong to two installments; multiple actual cheques may pay one installment.
// No link is inferred from date, amount, cheque number or contractual notes.
export const installmentChequeLinksTable = pgTable("installment_cheque_links", {
  chequeId: integer("cheque_id").primaryKey(),
  paymentInstallmentId: integer("payment_installment_id").notNull(),
  agreedContractAmount: numeric("agreed_contract_amount",{precision:14,scale:2}),
  replacesChequeId: integer("replaces_cheque_id"),
  createdBy: integer("created_by").notNull(),
  createdAt: timestamp("created_at", {withTimezone:true}).notNull().defaultNow(),
}, t => [
  foreignKey({ name:"installment_cheque_links_cheque_id_fkey", columns:[t.chequeId], foreignColumns:[chequesTable.id] }).onDelete("restrict"),
  foreignKey({ name:"installment_cheque_links_payment_installment_id_fkey", columns:[t.paymentInstallmentId], foreignColumns:[contractPaymentInstallmentsTable.id] }).onDelete("restrict"),
  foreignKey({ name:"installment_cheque_links_created_by_fkey", columns:[t.createdBy], foreignColumns:[usersTable.id] }).onDelete("restrict"),
  foreignKey({name:"installment_cheque_replaces_fk",columns:[t.replacesChequeId],foreignColumns:[chequesTable.id]}).onDelete("restrict"),
  unique("installment_cheque_replaces_uq").on(t.replacesChequeId),
  check("installment_cheque_replaces_ck",sql`${t.replacesChequeId} is null or ${t.replacesChequeId} <> ${t.chequeId}`),
  index("installment_cheque_links_installment_idx").on(t.paymentInstallmentId),
  check("installment_cheque_contract_amount_ck",sql`${t.agreedContractAmount} is null or ${t.agreedContractAmount} > 0`),
]);

// Current settlement metadata, not an independent ledger or receipt. FX is
// bookedAppliedILS - settlementILS; unallocatedBookedILS is true credit only.
// The service must validate ownership, receipt totals, collected status,
// contract rate, allocations and period locks in one tenant-locked transaction.
// Reversal must update this projection and audit together with the ledger.
export const receiptContractSettlementsTable = pgTable("receipt_contract_settlements", {
  receiptVoucherId: integer("receipt_voucher_id").primaryKey(),
  contractId: integer("contract_id").notNull(),
  contractCurrency: text("contract_currency").notNull(),
  effectiveDate: date("effective_date", {mode:"string"}).notNull(),
  appliedReceiptAmount: numeric("applied_receipt_amount", {precision:14,scale:2}).notNull(),
  unallocatedReceiptAmount: numeric("unallocated_receipt_amount", {precision:14,scale:2}).notNull(),
  settledContractAmount: numeric("settled_contract_amount", {precision:14,scale:2}).notNull(),
  bookedAppliedILS: numeric("booked_applied_ils", {precision:14,scale:2}).notNull(),
  settlementILS: numeric("settlement_ils", {precision:14,scale:2}).notNull(),
  unallocatedBookedILS: numeric("unallocated_booked_ils", {precision:14,scale:2}).notNull(),
  createdBy: integer("created_by").notNull(),
  createdAt: timestamp("created_at", {withTimezone:true}).notNull().defaultNow(),
}, t => [
  foreignKey({ name:"receipt_contract_settlements_receipt_voucher_id_fkey", columns:[t.receiptVoucherId], foreignColumns:[receiptVouchersTable.id] }).onDelete("restrict"),
  foreignKey({ name:"receipt_contract_settlements_contract_id_fkey", columns:[t.contractId], foreignColumns:[contractsTable.id] }).onDelete("restrict"),
  foreignKey({ name:"receipt_contract_settlements_created_by_fkey", columns:[t.createdBy], foreignColumns:[usersTable.id] }).onDelete("restrict"),
  index("receipt_contract_settlements_contract_idx").on(t.contractId),
  check("receipt_contract_settlements_currency_ck", sql`length(trim(${t.contractCurrency})) > 0`),
  check("receipt_contract_settlements_amounts_ck", sql`
    ${t.appliedReceiptAmount} >= 0 AND ${t.unallocatedReceiptAmount} >= 0 AND
    ${t.settledContractAmount} >= 0 AND ${t.bookedAppliedILS} >= 0 AND
    ${t.settlementILS} >= 0 AND ${t.unallocatedBookedILS} >= 0 AND
    ${t.appliedReceiptAmount} + ${t.unallocatedReceiptAmount} > 0 AND
    ${t.bookedAppliedILS} + ${t.unallocatedBookedILS} > 0 AND
    ((${t.settledContractAmount} = 0 AND ${t.settlementILS} = 0 AND ${t.appliedReceiptAmount} = 0 AND ${t.bookedAppliedILS} = 0)
     OR (${t.settledContractAmount} > 0 AND ${t.settlementILS} > 0 AND ${t.appliedReceiptAmount} > 0))`),
]);

// REC-INT: append-only retry events. The first recorded retry is attempt 1;
// earlier legacy attempts are not invented. A request is a schedule, never
// evidence of a deposit or receipt. Actual presentation/result dates are
// independent of the physical cheque's original due date. Writers must use
// the same locked transaction as cheque settlement, with audited reversals.
export const chequeCollectionAttemptsTable = pgTable("cheque_collection_attempts", {
  id: serial("id").primaryKey(),
  chequeId: integer("cheque_id").notNull(),
  attemptNumber: integer("attempt_number").notNull(),
  eventType: text("event_type").notNull(),
  eventDate: date("event_date", {mode:"string"}).notNull(),
  originalDueDate: date("original_due_date", {mode:"string"}).notNull(),
  requestKey: text("request_key").notNull(),
  reason: text("reason").notNull(),
  bankAccountId: integer("bank_account_id"),
  actualBookedILS: numeric("actual_booked_ils",{precision:14,scale:2}),
  createdBy: integer("created_by").notNull(),
  createdAt: timestamp("created_at", {withTimezone:true}).notNull().defaultNow(),
}, t => [
  foreignKey({name:"cheque_attempt_cheque_id_fk",columns:[t.chequeId],foreignColumns:[chequesTable.id]}).onDelete("restrict"),
  foreignKey({name:"cheque_attempt_bank_account_id_fk",columns:[t.bankAccountId],foreignColumns:[bankAccountsTable.id]}).onDelete("restrict"),
  foreignKey({name:"cheque_attempt_created_by_fk",columns:[t.createdBy],foreignColumns:[usersTable.id]}).onDelete("restrict"),
  unique("cheque_attempt_event_uq").on(t.chequeId,t.attemptNumber,t.eventType),
  unique("cheque_attempt_request_uq").on(t.chequeId,t.requestKey),
  check("cheque_attempt_number_ck", sql`${t.attemptNumber} > 0`),
  check("cheque_attempt_event_ck", sql`${t.eventType} in ('requested', 'presented', 'cleared', 'bounced', 'returned', 'cancelled', 'retired')`),
  check("cheque_attempt_reason_ck", sql`length(trim(${t.reason})) > 0`),
  check("cheque_attempt_request_key_ck", sql`length(trim(${t.requestKey})) > 0`),
  check("cheque_attempt_actual_booked_ck", sql`((${t.eventType} = 'cleared' AND ${t.actualBookedILS} IS NOT NULL AND ${t.actualBookedILS} > 0) OR (${t.eventType} <> 'cleared' AND ${t.actualBookedILS} IS NULL))`),
  check("cheque_attempt_bank_ck", sql`${t.eventType} = 'requested' OR ${t.eventType} = 'cancelled' OR ${t.eventType} = 'retired' OR ${t.bankAccountId} IS NOT NULL`),
]);
