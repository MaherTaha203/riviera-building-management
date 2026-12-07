import { Router } from "express";
import { db, documentsTable, tenantsTable, contractsTable, unitsTable } from "@workspace/db";
import { eq, and, type SQL } from "drizzle-orm";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { validateBody } from "../lib/validate";
import { CreateDocumentBody } from "@workspace/api-zod";

const router = Router();

import { validatedDocumentSize } from "../lib/documentValidation";

const entityTypes = new Set(["general","tenant","contract","unit"]);
function strictId(value: unknown): number | null {
  if(typeof value!=="string" || !/^[1-9][0-9]*$/.test(value)) return null;
  const n=Number(value); return Number.isSafeInteger(n)&&n<=2147483647?n:null;
}

router.get("/documents", authMiddleware, async (req, res): Promise<void> => {
  const entityType = req.query.entityType;
  const entityId = req.query.entityId == null ? null : strictId(req.query.entityId);
  if ((entityType != null && (typeof entityType !== "string" || !entityTypes.has(entityType))) || (req.query.entityId != null && entityId == null)) {
    res.status(400).json({error:"مرشح غير صالح"}); return;
  }

  const conditions: SQL[] = [];
  if (typeof entityType === "string") conditions.push(eq(documentsTable.entityType, entityType));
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
  if(typeof name!=="string" || !name.trim() || name.length>255 || /[\x00-\x1f\x7f]/.test(name) ||
     !entityTypes.has(entityType) || typeof fileType!=="string" || (entityType==="general" ? entityId!=null : !Number.isInteger(entityId)||entityId<=0||entityId>2147483647)) {
    res.status(400).json({error:"بيانات المستند أو الكيان غير صالحة"}); return;
  }
  const actualSize=validatedDocumentSize(fileUrl,fileType);
  if(actualSize===false || (fileSize!=null && fileSize!==actualSize)){
    res.status(400).json({error:"نوع الملف أو حجمه أو بنيته غير صالح"}); return;
  }
  const doc=await db.transaction(async tx=>{
    let exists=true;
    if(entityType==="tenant") exists=(await tx.select({id:tenantsTable.id}).from(tenantsTable).where(eq(tenantsTable.id,entityId)).limit(1)).length===1;
    if(entityType==="contract") exists=(await tx.select({id:contractsTable.id}).from(contractsTable).where(eq(contractsTable.id,entityId)).limit(1)).length===1;
    if(entityType==="unit") exists=(await tx.select({id:unitsTable.id}).from(unitsTable).where(eq(unitsTable.id,entityId)).limit(1)).length===1;
    if(!exists) return null;
    const [created]=await tx.insert(documentsTable).values({name:name.trim(),entityType,entityId:entityId??null,fileType:fileType.toLowerCase(),fileSize:actualSize,fileUrl:fileUrl||null,notes:notes??null}).returning();
    await logAction(user,"CREATE","document",created.id,undefined,tx);
    return created;
  });
  if(!doc){res.status(400).json({error:"الكيان المرتبط غير موجود"});return;}
  res.status(201).json({ ...doc, entityName: null });
});

router.get("/documents/:id", authMiddleware, async (req, res): Promise<void> => {
  const id = strictId(req.params.id);
  if(id==null){res.status(400).json({error:"معرّف غير صالح"});return;}
  const [d] = await db.select().from(documentsTable).where(eq(documentsTable.id, id));
  if (!d) { res.status(404).json({ error: "Not found" }); return; }
  res.json({ ...d, entityName: null });
});

router.delete("/documents/:id", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = strictId(req.params.id);
  if(id==null){res.status(400).json({error:"معرّف غير صالح"});return;}
  const d=await db.transaction(async tx=>{
    const [deleted]=await tx.delete(documentsTable).where(eq(documentsTable.id,id)).returning();
    if(deleted) await logAction(user,"DELETE","document",deleted.id,undefined,tx);
    return deleted;
  });
  if (!d) { res.status(404).json({ error: "Not found" }); return; }
  res.sendStatus(204);
});

export default router;
