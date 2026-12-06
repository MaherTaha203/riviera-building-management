import { Router } from "express";
import { comparePassword } from "../lib/hash";
import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { signToken, authMiddleware, type JwtPayload } from "../lib/auth";
import { validateBody } from "../lib/validate";
import { LoginBody } from "@workspace/api-zod";
import { smark } from "../lib/diag";

const router = Router();

// Per-instance protection; distributed deployments also need a shared
// limiter at the gateway. Bound memory and do not trust forwarded IP headers.
const attempts = new Map<string, { count: number; until: number }>();
const WINDOW_MS = 60_000;
function allowLogin(key: string): boolean {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
  const old = attempts.get(key);
  if (old) {
    if (old.count >= 10) return false;
    old.count++;
    return true;
  }
  if (attempts.size >= 10_000) return false;
  attempts.set(key, { count: 1, until: now + WINDOW_MS });
  return true;
}


router.post("/auth/login", validateBody(LoginBody), async (req, res): Promise<void> => {
  smark("login_received");
  const { username, password } = req.body;
  if (typeof username !== "string" || typeof password !== "string" || !username || !password || username.length > 256 || Buffer.byteLength(password, "utf8") > 72) {
    res.status(400).json({ error: "Username and password required" });
    return;
  }
  if (!allowLogin(username.toLowerCase())) {
    res.setHeader("Retry-After", "60");
    res.status(429).json({error:"محاولات دخول كثيرة، أعد المحاولة لاحقاً"});
    return;
  }
  const [user] = await db.select().from(usersTable).where(eq(usersTable.username, username));
  smark("user_lookup");
  if (!user) {
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }
  const valid = await comparePassword(password, user.passwordHash);
  smark("bcrypt");
  if (!valid) {
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }
  attempts.delete(username.toLowerCase());
  const token = signToken({ userId: user.id, username: user.username, name: user.name, role: user.role });
  smark("jwt_sign");
  res.json({
    token,
    user: { id: user.id, username: user.username, name: user.name, role: user.role, createdAt: user.createdAt },
  });
});

router.get("/auth/me", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const [dbUser] = await db.select().from(usersTable).where(eq(usersTable.id, user.userId));
  if (!dbUser) {
    res.status(401).json({ error: "User not found" });
    return;
  }
  res.json({ id: dbUser.id, username: dbUser.username, name: dbUser.name, role: dbUser.role, createdAt: dbUser.createdAt });
});

router.post("/auth/logout", (_req, res): void => {
  res.json({ ok: true });
});

export default router;
