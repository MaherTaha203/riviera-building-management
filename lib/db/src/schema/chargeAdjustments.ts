import { pgTable, serial, integer, text, numeric, date, timestamp, unique, check, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { rentChargesTable } from "./rentCharges";
import { usersTable } from "./users";

// Immutable financial adjustment events. Net charge amounts are projections;
// original accruals and receipt journal entries are never rewritten.
export const chargeAdjustmentsTable = pgTable("charge_adjustments", {
  id: serial("id").primaryKey(),
  chargeId: integer("charge_id").notNull().references(()=>rentChargesTable.id,{onDelete:"restrict"}),
  requestKey: text("request_key").notNull(),
  effectiveDate: date("effective_date",{mode:"string"}).notNull(),
  deltaILS: numeric("delta_ils",{precision:14,scale:2}).notNull(),
  beforeILS: numeric("before_ils",{precision:14,scale:2}).notNull(),
  afterILS: numeric("after_ils",{precision:14,scale:2}).notNull(),
  reason: text("reason").notNull(),
  createdBy: integer("created_by").notNull().references(()=>usersTable.id,{onDelete:"restrict"}),
  createdAt: timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
},t=>[
  unique("charge_adjustments_request_uq").on(t.chargeId,t.requestKey),
  check("charge_adjustments_amount_ck",sql`${t.deltaILS} <> 0 and ${t.beforeILS} >= 0 and ${t.afterILS} >= 0 and ${t.beforeILS} + ${t.deltaILS} = ${t.afterILS}`),
  index("charge_adjustments_charge_date_idx").on(t.chargeId,t.effectiveDate),
]);
