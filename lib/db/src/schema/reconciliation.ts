import { pgTable, integer, text, numeric, date, timestamp, index, check, foreignKey } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { chequesTable } from "./cheques";
import { contractPaymentInstallmentsTable } from "./contractPaymentPlans";
import { contractsTable } from "./contracts";
import { receiptVouchersTable } from "./receiptVouchers";
import { usersTable } from "./users";

// Explicit association, independent of cheque collection. One cheque cannot
// belong to two installments; multiple actual cheques may pay one installment.
// No link is inferred from date, amount, cheque number or contractual notes.
export const installmentChequeLinksTable = pgTable("installment_cheque_links", {
  chequeId: integer("cheque_id").primaryKey(),
  paymentInstallmentId: integer("payment_installment_id").notNull(),
  createdBy: integer("created_by").notNull(),
  createdAt: timestamp("created_at", {withTimezone:true}).notNull().defaultNow(),
}, t => [
  foreignKey({ name:"installment_cheque_links_cheque_id_fkey", columns:[t.chequeId], foreignColumns:[chequesTable.id] }).onDelete("restrict"),
  foreignKey({ name:"installment_cheque_links_payment_installment_id_fkey", columns:[t.paymentInstallmentId], foreignColumns:[contractPaymentInstallmentsTable.id] }).onDelete("restrict"),
  foreignKey({ name:"installment_cheque_links_created_by_fkey", columns:[t.createdBy], foreignColumns:[usersTable.id] }).onDelete("restrict"),
  index("installment_cheque_links_installment_idx").on(t.paymentInstallmentId),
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
