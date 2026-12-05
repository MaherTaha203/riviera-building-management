import { pgTable, text, serial, timestamp, numeric, integer, date, index, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { tenantsTable } from "./tenants";
import { unitsTable } from "./units";

export const contractsTable = pgTable("contracts", {
  id: serial("id").primaryKey(),
  contractNumber: text("contract_number").notNull().unique(),
  // Real FKs (freeze §): never orphan a contract's tenant/unit. RESTRICT so a
  // referenced tenant/unit cannot be deleted out from under a contract.
  tenantId: integer("tenant_id").notNull().references(() => tenantsTable.id, { onDelete: "restrict" }),
  unitId: integer("unit_id").notNull().references(() => unitsTable.id, { onDelete: "restrict" }),
  startDate: date("start_date", { mode: "string" }).notNull(),
  endDate: date("end_date", { mode: "string" }).notNull(),
  rentAmount: numeric("rent_amount", { precision: 14, scale: 2 }).notNull(),
  currency: text("currency").notNull().default("ILS"),
  exchangeRate: numeric("exchange_rate", { precision: 10, scale: 4 }).notNull().default("1"),
  rentAmountILS: numeric("rent_amount_ils", { precision: 14, scale: 2 }).notNull(),
  paymentFrequency: text("payment_frequency").notNull().default("monthly"),
  // What rentAmount/rentAmountILS MEANS — the one thing the amount alone can
  // never say, and getting it wrong is not a rounding error:
  //   'per_period' → the amount is the rent for ONE payment period.
  //   'annual'     → the amount is the rent for the WHOLE contract term, to be
  //                  divided across its payment periods.
  // A contract was entered with the yearly rent (48,000) while the system read
  // it as the monthly rent, and generation duly charged 48,000 per month —
  // 576,000 against a real 48,000. Defaults to 'per_period', so every existing
  // contract keeps exactly the meaning it was entered with.
  rentBasis: text("rent_basis").notNull().default("per_period"),
  status: text("status").notNull().default("active"),
  notes: text("notes"),
  depositAmount: numeric("deposit_amount", { precision: 14, scale: 2 }),
  paymentCount: integer("payment_count"),
  additionalTerms: text("additional_terms"),
  paymentMethod: text("payment_method"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  // Index the foreign-key columns: every tenant/unit delete checks these for
  // dependents, and list/statement endpoints filter and join on them.
  index("contracts_tenant_id_idx").on(t.tenantId),
  index("contracts_unit_id_idx").on(t.unitId),
  // Guard the basis at the database, not only in the request validator: it
  // decides how every charge amount is computed, so an unrecognised value must
  // not be storable by any path (a script, a manual fix, a future route).
  check("contracts_rent_basis_ck", sql`${t.rentBasis} in ('per_period', 'annual')`),
]);

export const insertContractSchema = createInsertSchema(contractsTable).omit({ id: true, createdAt: true, updatedAt: true, contractNumber: true });
export type InsertContract = z.infer<typeof insertContractSchema>;
export type Contract = typeof contractsTable.$inferSelect;
