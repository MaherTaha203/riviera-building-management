import { Router } from "express";
import { db, settingsTable, exchangeRatesTable, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { hashPassword } from "../lib/hash";
import { authMiddleware, requireRole, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { validateBody } from "../lib/validate";
import { UpdateSettingsBody, UpdateExchangeRatesBody, CreateUserBody, UpdateUserBody } from "@workspace/api-zod";
import { getLiveRates } from "../lib/fx";

const router = Router();

// Settings
router.get("/settings", authMiddleware, async (_req, res): Promise<void> => {
  let [s] = await db.select().from(settingsTable);
  if (!s) {
    [s] = await db.insert(settingsTable).values({}).returning();
  }
  res.json({ ...s, lateFeeGraceDays: Number(s.lateFeeGraceDays), lateFeeRate: Number(s.lateFeeRate) });
});

router.patch("/settings", authMiddleware, validateBody(UpdateSettingsBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const [s] = await db.select().from(settingsTable);
  const { buildingName, buildingAddress, defaultCurrency, phone, email, taxNumber,
    lateFeeEnabled, lateFeeGraceDays, lateFeeMode, lateFeeRate } = req.body;
  const updates: Record<string, unknown> = {};
  if (buildingName != null) updates.buildingName = buildingName;
  if (buildingAddress != null) updates.buildingAddress = buildingAddress;
  if (defaultCurrency != null) updates.defaultCurrency = defaultCurrency;
  if (phone !== undefined) updates.phone = phone;
  if (email !== undefined) updates.email = email;
  if (taxNumber !== undefined) updates.taxNumber = taxNumber;
  if (lateFeeEnabled != null) updates.lateFeeEnabled = String(lateFeeEnabled);
  if (lateFeeGraceDays != null) updates.lateFeeGraceDays = String(Math.max(0, Math.trunc(Number(lateFeeGraceDays))));
  if (lateFeeMode != null) updates.lateFeeMode = lateFeeMode;
  if (lateFeeRate != null) updates.lateFeeRate = String(Number(lateFeeRate));
  let updated;
  if (s) {
    [updated] = await db.update(settingsTable).set(updates).where(eq(settingsTable.id, s.id)).returning();
  } else {
    [updated] = await db.insert(settingsTable).values(updates).returning();
  }
  await logAction(user, "UPDATE", "settings");
  res.json({ ...updated, lateFeeGraceDays: Number(updated.lateFeeGraceDays), lateFeeRate: Number(updated.lateFeeRate) });
});

// Exchange rates. The stored row is the manual fallback / last-known-good;
// when auto-fetch is enabled (FX_AUTO, default on) we serve LIVE rates and fall
// back to the stored manual value whenever the upstream is unreachable.
router.get("/settings/exchange-rates", authMiddleware, async (_req, res): Promise<void> => {
  let [r] = await db.select().from(exchangeRatesTable);
  if (!r) {
    [r] = await db.insert(exchangeRatesTable).values({}).returning();
  }
  const live = await getLiveRates();
  if (live) {
    res.json({ usdToILS: live.usdToILS, jodToILS: live.jodToILS, updatedAt: live.fetchedAt, source: "auto" });
    return;
  }
  res.json({ usdToILS: Number(r.usdToILS), jodToILS: Number(r.jodToILS), updatedAt: r.updatedAt, source: "manual" });
});

router.patch("/settings/exchange-rates", authMiddleware, validateBody(UpdateExchangeRatesBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const { usdToILS, jodToILS } = req.body;
  const [r] = await db.select().from(exchangeRatesTable);
  let updated;
  if (r) {
    [updated] = await db.update(exchangeRatesTable).set({ usdToILS: String(usdToILS), jodToILS: String(jodToILS) }).where(eq(exchangeRatesTable.id, r.id)).returning();
  } else {
    [updated] = await db.insert(exchangeRatesTable).values({ usdToILS: String(usdToILS), jodToILS: String(jodToILS) }).returning();
  }
  await logAction(user, "UPDATE", "exchange_rates");
  res.json({ usdToILS: Number(updated.usdToILS), jodToILS: Number(updated.jodToILS), updatedAt: updated.updatedAt });
});

// Users
router.get("/settings/users", authMiddleware, async (_req, res): Promise<void> => {
  const users = await db.select({ id: usersTable.id, username: usersTable.username, name: usersTable.name, role: usersTable.role, createdAt: usersTable.createdAt }).from(usersTable);
  res.json(users);
});

router.post("/settings/users", authMiddleware, requireRole("admin"), validateBody(CreateUserBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const { username, name, password, role } = req.body;
  if (!username || !name || !password || !["admin", "manager", "viewer"].includes(role) || Buffer.byteLength(password, "utf8") > 72) {
    res.status(400).json({ error: "Missing required fields" });
    return;
  }
  const passwordHash = await hashPassword(password);
  const [newUser] = await db.insert(usersTable).values({ username, name, passwordHash, role }).returning();
  await logAction(user, "CREATE", "user", newUser.id);
  res.status(201).json({ id: newUser.id, username: newUser.username, name: newUser.name, role: newUser.role, createdAt: newUser.createdAt });
});

router.patch("/settings/users/:id", authMiddleware, requireRole("admin"), validateBody(UpdateUserBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const { name, password, role } = req.body;
  if (!Number.isSafeInteger(id) || id <= 0 || (role != null && !["admin","manager","viewer"].includes(role)) || (password && Buffer.byteLength(password, "utf8") > 72)) {
    res.status(400).json({error:"بيانات المستخدم غير صالحة"}); return;
  }
  if (id === user.userId && role != null && role !== "admin") {
    res.status(400).json({error:"لا يمكن للمدير إزالة صلاحياته بنفسه"}); return;
  }
  const updates: Record<string, unknown> = {};
  if (name != null) updates.name = name;
  if (role != null) updates.role = role;
  if (password) updates.passwordHash = await hashPassword(password);
  if (!Object.keys(updates).length) { res.status(400).json({error:"لا توجد تعديلات"}); return; }
  const [u] = await db.update(usersTable).set(updates).where(eq(usersTable.id, id)).returning();
  if (!u) { res.status(404).json({ error: "User not found" }); return; }
  await logAction(user, "UPDATE", "user", u.id);
  res.json({ id: u.id, username: u.username, name: u.name, role: u.role, createdAt: u.createdAt });
});

router.delete("/settings/users/:id", authMiddleware, requireRole("admin"), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  if (id === user.userId) {
    res.status(400).json({ error: "Cannot delete your own account" });
    return;
  }
  const [u] = await db.delete(usersTable).where(eq(usersTable.id, id)).returning();
  if (!u) { res.status(404).json({ error: "User not found" }); return; }
  await logAction(user, "DELETE", "user", u.id);
  res.sendStatus(204);
});

export default router;
