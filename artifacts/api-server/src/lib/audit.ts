import { db, auditLogTable } from "@workspace/db";
import { JwtPayload } from "./auth";

export async function logAction(
  user: JwtPayload,
  action: string,
  entityType: string,
  entityId?: number,
  details?: string,
  tx: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0] = db,
): Promise<void> {
  await tx.insert(auditLogTable).values({
    action,
    entityType,
    entityId: entityId ?? null,
    userId: user.userId,
    userName: user.name,
    details: details ?? null,
  });
}
