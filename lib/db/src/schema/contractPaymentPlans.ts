import { pgTable, serial, integer, text, numeric, jsonb, timestamp, date, unique, check, index, uniqueIndex, foreignKey, type AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { contractsTable } from "./contracts";
import { usersTable } from "./users";
import { rentChargesTable } from "./rentCharges";

// Immutable revisions of contractual payment agreements. Drafts are not
// financial events. Approval/generation must be integrated before activation.
export const contractPaymentPlansTable = pgTable("contract_payment_plans", {
  id: serial("id").primaryKey(),
  contractId: integer("contract_id").notNull().references(() => contractsTable.id, { onDelete: "restrict" }),
  revision: integer("revision").notNull(),
  status: text("status").notNull().default("draft"),
  currency: text("currency").notNull(),
  exchangeRate: numeric("exchange_rate", { precision: 10, scale: 4 }).notNull(),
  total: numeric("total", { precision: 14, scale: 2 }).notNull(),
  totalILS: numeric("total_ils", { precision: 14, scale: 2 }).notNull(),
  recognitionSnapshot: jsonb("recognition_snapshot").$type<Array<{periodStart:string;periodEnd:string;amountILSCents:number}>>(),
  revisionReason: text("revision_reason"),
  effectiveDate: date("effective_date", {mode:"string"}),
  createdBy: integer("created_by").notNull().references(() => usersTable.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  unique("contract_payment_plans_revision_uq").on(t.contractId, t.revision),
  uniqueIndex("contract_payment_plans_approved_uq").on(t.contractId).where(sql`${t.status} = 'approved'`),
  check("contract_payment_plans_revision_ck", sql`${t.revision} > 0`),
  check("contract_payment_plans_status_ck", sql`${t.status} in ('draft', 'approved', 'superseded')`),
  check("contract_payment_plans_amount_ck", sql`${t.total} > 0 and ${t.totalILS} > 0 and ${t.exchangeRate} > 0`),
]);

export const contractPaymentInstallmentsTable = pgTable("contract_payment_installments", {
  id: serial("id").primaryKey(),
  planId: integer("plan_id").notNull().references(() => contractPaymentPlansTable.id, { onDelete: "restrict" }),
  position: integer("position").notNull(),
  dueDate: date("due_date", { mode: "string" }).notNull(),
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  paymentMethod: text("payment_method").$type<"cash"|"cheque"|"bank_transfer"|"other">(),
  // Optional contractual instructions only; never an actual receipt or cheque.
  paymentDetails: jsonb("payment_details").$type<{note?:string;parts?:Array<{method:"cash"|"cheque"|"bank_transfer"|"other";amount:string;note?:string}>}>(),
  // Historical charge identity carried into a new agreement; never reissued.
  carriedChargeId: integer("carried_charge_id").references(():AnyPgColumn=>rentChargesTable.id,{onDelete:"restrict"}),
  carriedInstallmentId: integer("carried_installment_id"),
}, t => [
  unique("contract_payment_installments_position_uq").on(t.planId, t.position),
  unique("contract_payment_installments_carry_uq").on(t.planId,t.carriedChargeId),
  foreignKey({name:"contract_installment_original_fk",columns:[t.carriedInstallmentId],foreignColumns:[t.id]}).onDelete("restrict"),
  unique("contract_payment_installments_identity_uq").on(t.planId,t.carriedInstallmentId),
  check("contract_payment_installments_identity_ck",sql`${t.carriedInstallmentId} is null or ${t.carriedInstallmentId} <> ${t.id}`),
  check("contract_payment_installments_carry_ck",sql`${t.carriedChargeId} > 0`),
  check("contract_payment_installments_position_ck", sql`${t.position} > 0`),
  check("contract_payment_installments_amount_ck", sql`${t.amount} > 0`),
  check("contract_payment_installments_method_ck", sql`${t.paymentMethod} in ('cash', 'cheque', 'bank_transfer', 'other')`),
  index("contract_payment_installments_due_date_idx").on(t.dueDate),
]);
