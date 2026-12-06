import { Router } from "express";
import { db, documentsTable, tenantsTable, contractsTable, unitsTable } from "@workspace/db";
import { eq, and, type SQL } from "drizzle-orm";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { validateBody } from "../lib/validate";
import { CreateDocumentBody } from "@workspace/api-zod";

const router = Router();

// Accept only supported binary document formats; verify declared MIME and magic bytes.
function validDocument(fileUrl: unknown, fileType: unknown): boolean {
  if (fileUrl == null || fileUrl === "") return true;
  if (typeof fileUrl !== "string" || typeof fileType !== "string") return false;
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(fileUrl);
  if (!m || m[2].length > 24_000_000 || m[2].length % 4 !== 0) return false;
  const data = Buffer.from(m[2], "base64");
  if (data.toString("base64") !== m[2] || data.length === 0) return false;
  const ext = fileType.toLowerCase();
  const starts = (hex: string) => data.subarray(0, hex.length / 2).equals(Buffer.from(hex, "hex"));
  switch (ext) {
    case "pdf": return m[1] === "application/pdf" && starts("255044462d");
    case "jpg": case "jpeg": return m[1] === "image/jpeg" && starts("ffd8ff");
    case "png": return m[1] === "image/png" && starts("89504e470d0a1a0a");
    case "doc": return m[1] === "application/msword" && starts("d0cf11e0a1b11ae1");
    case "xls": return m[1] === "application/vnd.ms-excel" && starts("d0cf11e0a1b11ae1");
    case "docx": return m[1] === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" && starts("504b0304");
    case "xlsx": return m[1] === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" && starts("504b0304");
    default: return false;
  }
}


router.get("/documents", authMiddleware, async (req, res): Promise<void> => {
  const entityType = req.query.entityType as string | undefined;
  const entityId = req.query.entityId ? parseInt(req.query.entityId as string, 10) : null;

  const conditions: SQL[] = [];
  if (entityType) conditions.push(eq(documentsTable.entityType, entityType));
  if (entityId) conditions.push(eq(documentsTable.entityId, entityId));

  const docs = await db.select().from(documentsTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(documentsTable.createdAt);

  const tenants = await db.select({ id: tenantsTable.id, name: tenantsTable.name }).from(tenantsTable);
  const contracts = await db.select({ id: contractsTable.id, contractNumber: contractsTable.contractNumber }).from(contractsTable);
  const units = await db.select({ id: unitsTable.id, unitNumber: unitsTable.unitNumber }).from(unitsTable);
  const nameMap: Record<string, Record<number, string>> = {
    tenant: Object.fromEntries(tenants.map(t => [t.id, t.name])),
    contract: Object.fromEntries(contracts.map(c => [c.id, c.contractNumber])),
    unit: Object.fromEntries(units.map(u => [u.id, u.unitNumber])),
  };

  res.json(docs.map(d => ({ ...d, entityName: d.entityId && nameMap[d.entityType] ? nameMap[d.entityType][d.entityId] ?? null : null })));
});

router.post("/documents", authMiddleware, validateBody(CreateDocumentBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const { name, entityType, entityId, fileType, fileSize, fileUrl, notes } = req.body;
  if (!name || !entityType || !fileType) {
    res.status(400).json({ error: "Missing required fields" });
    return;
  }
  if (!validDocument(fileUrl, fileType)) {
    res.status(400).json({ error: "نوع الملف أو محتواه غير صالح" }); return;
  }
  const [doc] = await db.insert(documentsTable).values({
    name, entityType, entityId: entityId ? Number(entityId) : null,
    fileType, fileSize: fileSize ?? null, fileUrl: fileUrl ?? null, notes: notes ?? null,
  }).returning();
  await logAction(user, "CREATE", "document", doc.id);
  res.status(201).json({ ...doc, entityName: null });
});

router.get("/documents/:id", authMiddleware, async (req, res): Promise<void> => {
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const [d] = await db.select().from(documentsTable).where(eq(documentsTable.id, id));
  if (!d) { res.status(404).json({ error: "Not found" }); return; }
  res.json({ ...d, entityName: null });
});

router.delete("/documents/:id", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const [d] = await db.delete(documentsTable).where(eq(documentsTable.id, id)).returning();
  if (!d) { res.status(404).json({ error: "Not found" }); return; }
  await logAction(user, "DELETE", "document", d.id);
  res.sendStatus(204);
});

export default router;
