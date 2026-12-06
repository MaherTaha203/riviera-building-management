import { Router } from "express";
import { createHmac, randomUUID } from "node:crypto";
import { comparePassword, hashPassword } from "../lib/hash";
import { db, usersTable, authSessionsTable } from "@workspace/db";
import { eq, and, sql } from "drizzle-orm";
import { signToken, authMiddleware, type JwtPayload } from "../lib/auth";
import { validateBody } from "../lib/validate";
import { LoginBody } from "@workspace/api-zod";
import { smark } from "../lib/diag";

const router = Router();
const dummyHash = await hashPassword(randomUUID());
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GLOBAL_LIMIT = 240;
const ACCOUNT_LIMIT = 10;

// Database-clock fixed windows; a secret-keyed 16,384-bucket space bounds
// storage even for arbitrary attacker-supplied usernames. No forwarded IP.
async function allowLogin(username: string): Promise<boolean> {
  const bucket = createHmac("sha256", process.env.SESSION_SECRET!).update(username.toLowerCase()).digest().readUInt16BE(0) % 16384;
  return db.transaction(async tx => {
    const claim = async (key: number, limit: number) => {
      const result = await tx.execute(sql`
        INSERT INTO auth_login_windows (bucket, window_start, attempts)
        VALUES (${key}, date_trunc('minute', now()), 1)
        ON CONFLICT (bucket) DO UPDATE SET
          attempts = CASE WHEN auth_login_windows.window_start < EXCLUDED.window_start THEN 1 ELSE auth_login_windows.attempts + 1 END,
          window_start = EXCLUDED.window_start
        WHERE auth_login_windows.window_start < EXCLUDED.window_start OR auth_login_windows.attempts < ${limit}
        RETURNING bucket
      `);
      return result.rows.length === 1;
    };
    if (!await claim(-1, GLOBAL_LIMIT)) return false;
    return claim(bucket, ACCOUNT_LIMIT);
  });
}

router.post("/auth/login", validateBody(LoginBody), async (req, res): Promise<void> => {
  smark("login_received");
  const { username, password } = req.body;
  if (typeof username !== "string" || typeof password !== "string" || !username || !password || username.length > 256 || Buffer.byteLength(password, "utf8") > 72) {
    res.status(400).json({ error: "Username and password required" }); return;
  }
  if (!await allowLogin(username)) {
    res.setHeader("Retry-After", "60");
    res.status(429).json({ error: "محاولات دخول كثيرة، أعد المحاولة لاحقاً" }); return;
  }
  const [user] = await db.select().from(usersTable).where(eq(usersTable.username, username));
  smark("user_lookup");
  // Both missing and existing accounts perform bcrypt and return identical errors.
  const valid = await comparePassword(password, user?.passwordHash ?? dummyHash);
  smark("bcrypt");
  if (!user || !valid || !["admin","manager","viewer"].includes(user.role)) {
    res.status(401).json({ error: "Invalid credentials" }); return;
  }
  const id = randomUUID();
  const current = await db.transaction(async tx => {
    // Prevent issuing a session using a password changed during bcrypt.
    const [locked] = await tx.select().from(usersTable).where(eq(usersTable.id, user.id)).for("update");
    if (!locked || locked.passwordHash !== user.passwordHash || !["admin","manager","viewer"].includes(locked.role)) return null;
    await tx.insert(authSessionsTable).values({ id, userId: locked.id, expiresAt: new Date(Date.now() + SESSION_TTL_MS) });
    return locked;
  });
  if (!current) { res.status(401).json({ error: "Invalid credentials" }); return; }
  // Bounded opportunistic cleanup; expiry is independently enforced on every request.
  await db.execute(sql`DELETE FROM auth_sessions WHERE id IN (SELECT id FROM auth_sessions WHERE expires_at <= now() LIMIT 500 FOR UPDATE SKIP LOCKED)`);
  const token = signToken({ userId: current.id, username: current.username, name: current.name, role: current.role }, id);
  smark("jwt_sign");
  res.json({ token, user: { id: current.id, username: current.username, name: current.name, role: current.role, createdAt: current.createdAt } });
});

router.get("/auth/me", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const [dbUser] = await db.select().from(usersTable).where(eq(usersTable.id, user.userId));
  if (!dbUser) { res.status(401).json({ error: "User not found" }); return; }
  res.json({ id: dbUser.id, username: dbUser.username, name: dbUser.name, role: dbUser.role, createdAt: dbUser.createdAt });
});

router.post("/auth/logout", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  await db.delete(authSessionsTable).where(and(eq(authSessionsTable.id, user.sessionId!), eq(authSessionsTable.userId, user.userId)));
  res.json({ ok: true });
});

export default router;
