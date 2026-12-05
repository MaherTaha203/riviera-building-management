import { pgTable, text, serial, timestamp, numeric, integer, date, index, unique, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { tenantsTable } from "./tenants";
import { bankAccountsTable } from "./bankAccounts";
import { receiptVouchersTable } from "./receiptVouchers";
import { paymentVouchersTable } from "./paymentVouchers";

export const chequesTable = pgTable("cheques", {
  id: serial("id").primaryKey(),
  chequeNumber: text("cheque_number").notNull(),
  type: text("type").notNull(),
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  currency: text("currency").notNull().default("ILS"),
  exchangeRate: numeric("exchange_rate", { precision: 10, scale: 4 }).notNull().default("1"),
  amountILS: numeric("amount_ils", { precision: 14, scale: 2 }).notNull(),
  bankName: text("bank_name").notNull(),
  chequeDate: date("cheque_date", { mode: "string" }).notNull(),
  dueDate: date("due_date", { mode: "string" }).notNull(),
  status: text("status").notNull().default("pending"),
  drawerName: text("drawer_name").notNull(),
  // Real FK (RESTRICT): a referenced tenant cannot be deleted while cheques point to them.
  tenantId: integer("tenant_id").references(() => tenantsTable.id, { onDelete: "restrict" }),
  // Phase C — which of OUR bank accounts the cheque settles against when it
  // clears: an incoming cheque is deposited into it (+), an outgoing one is
  // drawn from it (−). NB: `bankName` above is the DRAWER's bank, not ours.
  // Real FK (RESTRICT): a referenced bank account cannot be deleted.
  bankAccountId: integer("bank_account_id").references(() => bankAccountsTable.id, { onDelete: "restrict" }),
  // Cheque-settlement redesign — a cheque entered as a receipt/payment voucher's
  // payment method is no longer double-entered: saving that voucher creates
  // exactly one linked pending cheque here (at most one of the two, never both;
  // enforced below). A cheque created directly from the Cheques page (no
  // voucher — e.g. a cheque unrelated to any tenant) leaves both null. Real FKs
  // (RESTRICT) so a voucher can't be deleted out from under its cheque; unique
  // so a voucher can never end up with two linked cheques.
  receiptVoucherId: integer("receipt_voucher_id").references(() => receiptVouchersTable.id, { onDelete: "restrict" }),
  paymentVoucherId: integer("payment_voucher_id").references(() => paymentVouchersTable.id, { onDelete: "restrict" }),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  // Tenant deletion guard filters cheques by tenant_id.
  index("cheques_tenant_id_idx").on(t.tenantId),
  // Bank balance reconciliation (I2) sums cleared cheques per bank account.
  index("cheques_bank_account_id_idx").on(t.bankAccountId),
  unique("cheques_receipt_voucher_id_uq").on(t.receiptVoucherId),
  unique("cheques_payment_voucher_id_uq").on(t.paymentVoucherId),
  check(
    "cheques_single_source_voucher_ck",
    sql`not (${t.receiptVoucherId} is not null and ${t.paymentVoucherId} is not null)`,
  ),
]);

export const insertChequeSchema = createInsertSchema(chequesTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertCheque = z.infer<typeof insertChequeSchema>;
export type Cheque = typeof chequesTable.$inferSelect;
