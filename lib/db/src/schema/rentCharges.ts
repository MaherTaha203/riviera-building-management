import { pgTable, text, serial, timestamp, numeric, integer, date, index, unique, uniqueIndex, type AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { contractsTable } from "./contracts";
import { tenantsTable } from "./tenants";
import { usersTable } from "./users";
import { contractPaymentInstallmentsTable } from "./contractPaymentPlans";

// A rent charge is a RECEIVABLE (an accrual of what a tenant owes for one rent
// period), not a cash movement — so it lives here, NOT in the cash/bank ledger,
// which stays money-only. A tenant's amount due = Σ (amount − allocated) over
// their open charges. Charges are generated from the contract, one per period
// (freeze D2). Real FKs (RESTRICT) so history is never orphaned.
export const rentChargesTable = pgTable("rent_charges", {
  id: serial("id").primaryKey(),
  contractId: integer("contract_id").notNull().references(() => contractsTable.id, { onDelete: "restrict" }),
  tenantId: integer("tenant_id").notNull().references(() => tenantsTable.id, { onDelete: "restrict" }),
  periodStart: date("period_start", { mode: "string" }).notNull(),
  periodEnd: date("period_end", { mode: "string" }).notNull(),
  dueDate: date("due_date", { mode: "string" }).notNull(),
  // 'rent' (a periodic rent accrual) | 'late_fee' (a penalty on an overdue charge).
  kind: text("kind").notNull().default("rent"),
  // For a late fee: the overdue rent charge it penalizes (one late fee per charge).
  sourceChargeId: integer("source_charge_id").references((): AnyPgColumn => rentChargesTable.id, { onDelete: "restrict" }),
  // Manual agreement instalment identity; legacy rows retain NULL.
  paymentInstallmentId: integer("payment_installment_id").references(():AnyPgColumn => contractPaymentInstallmentsTable.id, { onDelete: "restrict" }),
  amountILS: numeric("amount_ils", { precision: 14, scale: 2 }).notNull(),
  // Kept in sync with Σ receipt_allocations for this charge (fast "amount due").
  allocatedILS: numeric("allocated_ils", { precision: 14, scale: 2 }).notNull().default("0"),
  // open | settled | cancelled. "settled" ⇔ allocated >= amount.
  status: text("status").notNull().default("open"),
  notes: text("notes"),
  createdBy: integer("created_by").references(() => usersTable.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  // One LIVE charge per contract per period per kind — keeps rent generation
  // idempotent while allowing a late-fee charge to share a period with its rent
  // charge.
  //
  // Partial, excluding cancelled rows, and that is the whole point: as a plain
  // unique constraint it also reserved the period for charges that had been
  // cancelled, so once a period's charge was voided no charge could ever be
  // generated for that period again. Re-generation silently created nothing and
  // the period stayed un-accrued forever — which is exactly what happened to a
  // contract whose wrong-amount charges were cancelled for re-generation. A
  // cancelled charge is void, so it must not hold its period hostage.
  uniqueIndex("rent_charges_contract_period_kind_uq")
    .on(t.contractId, t.periodStart, t.kind)
    .where(sql`${t.status} <> 'cancelled' and ${t.paymentInstallmentId} is null`),
  uniqueIndex("rent_charges_installment_kind_uq").on(t.paymentInstallmentId, t.kind)
    .where(sql`${t.status} <> 'cancelled' and ${t.paymentInstallmentId} is not null`),
  // One late fee per source charge (idempotent late-fee application; NULL for rent).
  unique("rent_charges_source_charge_uq").on(t.sourceChargeId),
  index("rent_charges_tenant_id_idx").on(t.tenantId),
  index("rent_charges_contract_id_idx").on(t.contractId),
]);

export const insertRentChargeSchema = createInsertSchema(rentChargesTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertRentCharge = z.infer<typeof insertRentChargeSchema>;
export type RentCharge = typeof rentChargesTable.$inferSelect;
