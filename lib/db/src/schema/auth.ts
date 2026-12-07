import { pgTable, uuid, integer, timestamp, index } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

// Session identifiers are random; neither bearer tokens nor password hashes are stored here.
export const authSessionsTable = pgTable("auth_sessions", {
  id: uuid("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, t => [index("auth_sessions_user_id_idx").on(t.userId), index("auth_sessions_expires_at_idx").on(t.expiresAt)]);

// Fixed bucket identifiers keep the login throttle table bounded.
export const authLoginWindowsTable = pgTable("auth_login_windows", {
  bucket: integer("bucket").primaryKey(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  attempts: integer("attempts").notNull(),
});
