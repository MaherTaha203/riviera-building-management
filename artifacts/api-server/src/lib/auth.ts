import jwt from "jsonwebtoken";
import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { Request, Response, NextFunction } from "express";

// Fail fast on a misconfigured deploy: without a signing secret the server would
// still boot and pass health checks, but every login/token verification would
// throw at runtime ("secretOrPrivateKey must have a value"). Mirror the
// DATABASE_URL guard in @workspace/db so misconfiguration is caught at startup.
const secret = process.env.SESSION_SECRET;
if (!secret) {
  throw new Error(
    "SESSION_SECRET must be set. Refusing to start without a JWT signing secret.",
  );
}
const JWT_SECRET: string = secret;

export interface JwtPayload {
  userId: number;
  username: string;
  name: string;
  role: string;
}

export function signToken(payload: JwtPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: "7d" });
}

export function verifyToken(token: string): JwtPayload {
  const payload = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
  if (typeof payload === "string" || !Number.isSafeInteger(payload.userId) || payload.userId <= 0) throw new Error("Invalid token subject");
  return payload as JwtPayload;
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  let payload: JwtPayload;
  try { payload = verifyToken(authHeader.slice(7)); }
  catch { res.status(401).json({ error: "Invalid token" }); return; }
  // Use the current database identity, never stale token role claims.
  const [user] = await db.select({ id: usersTable.id, username: usersTable.username, name: usersTable.name, role: usersTable.role }).from(usersTable).where(eq(usersTable.id, payload.userId));
  if (!user || !["admin", "manager", "viewer"].includes(user.role)) {
    res.status(401).json({ error: "Invalid account" }); return;
  }
  const safe = ["GET","HEAD","OPTIONS"].includes(req.method);
  if (!safe && user.role === "viewer" && req.path !== "/auth/logout") {
    res.status(403).json({ error: "حسابك للاطّلاع فقط ولا يمكنه إجراء تعديلات" }); return;
  }
  (req as Request & { user: JwtPayload }).user = { userId: user.id, username: user.username, name: user.name, role: user.role };
  next();
}

/**
 * Authorize by role. Must be used AFTER authMiddleware (which populates req.user).
 * Responds 403 when the authenticated user's role is not in the allowed set.
 */
export function requireRole(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const user = (req as Request & { user?: JwtPayload }).user;
    if (!user || !roles.includes(user.role)) {
      res.status(403).json({ error: "ليس لديك صلاحية للقيام بهذا الإجراء" });
      return;
    }
    next();
  };
}

