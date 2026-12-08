import { Router } from "express";
import { db, tenantsTable, contractsTable, receiptVouchersTable, chequesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { authMiddleware, type JwtPayload } from "../lib/auth";
import { logAction } from "../lib/audit";
import { validateBody } from "../lib/validate";
import { CreateTenantBody, UpdateTenantBody } from "@workspace/api-zod";
import { listTenants } from "../lib/listQueries";

const router = Router();

router.get("/tenants", authMiddleware, async (_req, res): Promise<void> => {
  res.json(await listTenants());
});

router.post("/tenants", authMiddleware, validateBody(CreateTenantBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const { name, type, phone, email, idNumber, address, notes } = req.body;
  if (!name || !type || !phone) {
    res.status(400).json({ error: "Missing required fields" });
    return;
  }
  const tenant = await db.transaction(async tx => {
    const [row] = await tx.insert(tenantsTable).values({ name, type, phone, email: email ?? null, idNumber: idNumber ?? null, address: address ?? null, notes: notes ?? null }).returning();
    if (row) await logAction(user, "CREATE", "tenant", row.id, undefined, tx);
    return row;
  });
  res.status(201).json({ ...tenant, balance: Number(tenant.balance) });
});

router.get("/tenants/:id", authMiddleware, async (req, res): Promise<void> => {
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const [tenant] = await db.select().from(tenantsTable).where(eq(tenantsTable.id, id));
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  res.json({ ...tenant, balance: Number(tenant.balance) });
});

router.patch("/tenants/:id", authMiddleware, validateBody(UpdateTenantBody), async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  const { name, type, phone, email, idNumber, address, notes } = req.body;
  const updates: Record<string, unknown> = {};
  if (name != null) updates.name = name;
  if (type != null) updates.type = type;
  if (phone != null) updates.phone = phone;
  if (email !== undefined) updates.email = email;
  if (idNumber !== undefined) updates.idNumber = idNumber;
  if (address !== undefined) updates.address = address;
  if (notes !== undefined) updates.notes = notes;
  const tenant = await db.transaction(async tx => {
    const [row] = await tx.update(tenantsTable).set(updates).where(eq(tenantsTable.id, id)).returning();
    if (row) await logAction(user, "UPDATE", "tenant", row.id, undefined, tx);
    return row;
  });
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  res.json({ ...tenant, balance: Number(tenant.balance) });
});

router.delete("/tenants/:id", authMiddleware, async (req, res): Promise<void> => {
  const user = (req as typeof req & { user: JwtPayload }).user;
  const id = parseInt(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, 10);
  // Referential integrity: block deletion while financial/contractual records still reference this tenant,
  // otherwise they become orphans that corrupt account statements and balances.
  const [depContract] = await db.select({ id: contractsTable.id }).from(contractsTable).where(eq(contractsTable.tenantId, id)).limit(1);
  const [depReceipt] = await db.select({ id: receiptVouchersTable.id }).from(receiptVouchersTable).where(eq(receiptVouchersTable.tenantId, id)).limit(1);
  const [depCheque] = await db.select({ id: chequesTable.id }).from(chequesTable).where(eq(chequesTable.tenantId, id)).limit(1);
  if (depContract || depReceipt || depCheque) {
    res.status(409).json({ error: "لا يمكن حذف المستأجر لارتباطه بعقود أو سندات أو شيكات" });
    return;
  }
  const tenant = await db.transaction(async tx => {
    const [row] = await tx.delete(tenantsTable).where(eq(tenantsTable.id, id)).returning();
    if (row) await logAction(user, "DELETE", "tenant", row.id, undefined, tx);
    return row;
  });
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  res.sendStatus(204);
});

export default router;
