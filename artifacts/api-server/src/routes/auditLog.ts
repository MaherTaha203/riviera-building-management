import { Router } from "express";
import { db, auditLogTable } from "@workspace/db";
import { sql } from "drizzle-orm";
import { authMiddleware } from "../lib/auth";

const router = Router();

router.get("/audit-log", authMiddleware, async (req, res): Promise<void> => {
  const parse=(v:unknown,fallback:number,max:number)=>{
    if(v==null)return fallback;
    if(typeof v!=="string" || !/^[1-9][0-9]*$/.test(v))return null;
    const n=Number(v);return Number.isSafeInteger(n)&&n<=max?n:null;
  };
  const page=parse(req.query.page,1,1000000),limit=parse(req.query.limit,50,200);
  if(page==null||limit==null){res.status(400).json({error:"صفحة أو حجم صفحة غير صالح"});return;}
  const offset=(page-1)*limit;

  const [countRow] = await db.select({ count: sql<number>`count(*)` }).from(auditLogTable);
  const entries = await db.select().from(auditLogTable).orderBy(sql`created_at desc`).limit(limit).offset(offset);

  res.json({ entries, total: Number(countRow.count), page, limit });
});

export default router;
