import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { db, pool, usersTable, authSessionsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { hashPassword } from "../lib/hash";

if (process.env.DATABASE_URL !== "postgres://ci:ci@localhost:5432/riviera_ci") throw new Error("Refusing non-isolated database");
const { default: app } = await import("../app");
const server = app.listen(0, "127.0.0.1");
await new Promise<void>(resolve => server.once("listening", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("Missing server address");
const base = "http://127.0.0.1:" + address.port + "/api";
const pass = "security-fixture-" + randomUUID();
const hash = await hashPassword(pass);
const tag = randomUUID().slice(0,8);
async function seed(role: string) {
  const username = "sec-" + role + "-" + randomUUID();
  await db.execute(sql`INSERT INTO users (id, username, name, password_hash, role) VALUES ((SELECT coalesce(max(id),0)+1 FROM users), ${username}, ${username}, ${hash}, ${role})`);
  const [u] = await db.select().from(usersTable).where(eq(usersTable.username,username));
  return u;
}
async function request(path: string, method = "GET", token?: string, body?: unknown) {
  return fetch(base + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
}
async function login(username: string, password = pass) {
  const res = await request("/auth/login","POST",undefined,{ username, password });
  assert.equal(res.status,200);
  return (await res.json() as {token:string}).token;
}
try {
  const a = await seed("admin"), b = await seed("admin"), m = await seed("manager"), v = await seed("viewer");
  const at = await login(a.username), bt = await login(b.username), mt = await login(m.username), vt = await login(v.username);
  // E02A: simulate a database audit insert failure against the isolated fixture.
  // A rejected request must leave every affected operational and ledger row intact.
  const unitBody = {unitNumber:"E02-"+tag, floor:"1", type:"apartment", area:80, status:"vacant"};
  const tenantBody = {name:"E02-"+tag, type:"individual", phone:"0"};
  const createFixture = async (path:string, body:unknown) => {
    const response=await request(path,"POST",at,body);
    assert.equal(response.status,201,"fixture creation "+path);
    return await response.json() as {id:number};
  };
  const unit=await createFixture("/units",unitBody);
  const tenant=await createFixture("/tenants",tenantBody);
  const contractBody={tenantId:tenant.id,unitId:unit.id,startDate:"2099-01-01",endDate:"2099-12-31",rentAmount:100,currency:"ILS",exchangeRate:1,paymentFrequency:"monthly",rentBasis:"per_period"};
  const contract=await createFixture("/contracts",contractBody);
  const freeUnit=await createFixture("/units",{...unitBody,unitNumber:unitBody.unitNumber+"-free"});
  const freeTenant=await createFixture("/tenants",{...tenantBody,name:tenantBody.name+"-free"});
  assert.equal((await request("/settings","GET",at)).status,200);
  assert.equal((await request("/settings/exchange-rates","GET",at)).status,200);
  // The full snapshot excludes sequence counters, which PostgreSQL deliberately
  // does not roll back. Data rows and every financial movement must be identical.
  const snapshot=async()=> (await db.execute(sql`
    SELECT jsonb_build_object(
      'units',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM units t),
      'tenants',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM tenants t),
      'contracts',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM contracts t),
      'charges',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM rent_charges t),
      'allocations',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM receipt_allocations t),
      'movements',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM financial_movements t),
      'settings',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM settings t),
      'rates',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM exchange_rates t),
      'audit',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM audit_log t)
    ) AS data`)).rows[0].data;
  const before=await snapshot();
  await db.execute(sql.raw("CREATE FUNCTION e02_test_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $e02$ BEGIN RAISE EXCEPTION 'E02 synthetic audit failure'; END; $e02$"));
  try {
    await db.execute(sql`CREATE TRIGGER e02_test_reject_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION e02_test_reject_audit()`);
    try {
      const attempts: Array<[string,string,unknown?]> = [
        ["/units","POST",{...unitBody,unitNumber:unitBody.unitNumber+"-blocked"}],
        ["/units/"+freeUnit.id,"PATCH",{description:"blocked update"}],
        ["/units/"+freeUnit.id,"DELETE"],
        ["/tenants","POST",{...tenantBody,name:tenantBody.name+"-blocked"}],
        ["/tenants/"+freeTenant.id,"PATCH",{name:"blocked update"}],
        ["/tenants/"+freeTenant.id,"DELETE"],
        ["/contracts","POST",{...contractBody,unitId:freeUnit.id,tenantId:freeTenant.id}],
        ["/contracts/"+contract.id,"PATCH",{notes:"blocked update"}],
        ["/contracts/"+contract.id,"DELETE"],
        ["/rent-charges/generate","POST",{contractId:contract.id,fromDate:"2099-01-01",upToDate:"2099-01-31"}],
        ["/settings","PATCH",{buildingName:"blocked update"}],
        ["/settings/exchange-rates","PATCH",{usdToILS:3.25,jodToILS:4.65}],
      ];
      for(const [path,method,body] of attempts){
        assert.equal((await request(path,method,at,body)).status,500,"audit failure "+method+" "+path);
        assert.deepEqual(await snapshot(),before,"rollback "+method+" "+path);
      }
    } finally { await db.execute(sql`DROP TRIGGER IF EXISTS e02_test_reject_audit ON audit_log`); }
  } finally { await db.execute(sql`DROP FUNCTION IF EXISTS e02_test_reject_audit()`); }
  assert.equal((await request("/contracts/"+contract.id,"PATCH",at,{notes:"audit restored"})).status,200);
  assert.equal((await request("/units/"+freeUnit.id,"DELETE",at)).status,204);
  assert.equal((await request("/tenants/"+freeTenant.id,"DELETE",at)).status,204);
  assert.equal((await request("/contracts/"+contract.id,"DELETE",at)).status,204);
  assert.equal((await request("/units/"+unit.id,"DELETE",at)).status,204);
  assert.equal((await request("/tenants/"+tenant.id,"DELETE",at)).status,204);
  console.log("PASS E02: 12 rejected writes rolled back with full row snapshots; normal writes recover");

  assert.equal((await request("/units")).status,401);
  assert.equal((await request("/units","GET",vt)).status,200);
  assert.equal((await request("/units","POST",vt,{})).status,403);
  assert.equal((await request("/settings/users/"+v.id,"PATCH",mt,{role:"admin"})).status,403);
  assert.equal((await request("/settings/users/"+v.id+"x","DELETE",at)).status,400);
  assert.equal((await request("/settings/users/"+a.id,"DELETE",at)).status,400);
  assert.equal((await request("/settings/users/"+a.id,"PATCH",at,{role:"viewer"})).status,400);
  assert.equal((await request("/documents?entityId=12x","GET",at)).status,400);
  assert.equal((await request("/audit-log?limit=1000000","GET",at)).status,400);
  const doc={name:"QA attachment",entityType:"general",fileType:"pdf",fileUrl:"data:application/pdf;base64,"+Buffer.from("%PDF-1.4\n%%EOF").toString("base64")};
  assert.equal((await request("/documents","POST",vt,doc)).status,403);
  assert.equal((await request("/documents","POST",at,{...doc,fileSize:1})).status,400);
  assert.equal((await request("/documents","POST",at,{...doc,entityType:"tenant",entityId:2147483647})).status,400);
  assert.equal((await request("/documents","POST",at,{...doc,fileType:"svg",fileUrl:"data:image/svg+xml;base64,"+Buffer.from("<svg/>").toString("base64")})).status,400);
  const created=await request("/documents","POST",at,doc);
  assert.equal(created.status,201);
  const document=await created.json() as {id:number,fileSize:number};
  assert.equal(document.fileSize,Buffer.byteLength("%PDF-1.4\n%%EOF"));
  assert.equal((await request("/documents/"+document.id,"GET",vt)).status,200);
  assert.equal((await request("/documents/"+document.id,"DELETE",at)).status,204);
  const allowed=await fetch(base+"/auth/me",{method:"OPTIONS",headers:{origin:"https://riviera-building.vercel.app","access-control-request-method":"GET"}});
  assert.equal(allowed.headers.get("access-control-allow-origin"),"https://riviera-building.vercel.app");
  const denied=await fetch(base+"/auth/me",{method:"OPTIONS",headers:{origin:"https://untrusted.invalid","access-control-request-method":"GET"}});
  assert.equal(denied.headers.get("access-control-allow-origin"),null);
  const vt2 = await login(v.username);
  assert.equal((await request("/auth/logout","POST",vt)).status,200);
  assert.equal((await request("/auth/me","GET",vt)).status,401);
  assert.equal((await request("/auth/me","GET",vt2)).status,200);
  const change = "changed-" + randomUUID();
  assert.equal((await request("/settings/users/"+v.id,"PATCH",at,{password:change})).status,200);
  assert.equal((await request("/auth/me","GET",vt2)).status,401);
  const vt3 = await login(v.username,change);
  assert.equal((await request("/auth/me","GET",vt3)).status,200);
  await db.update(authSessionsTable).set({expiresAt:new Date(0)}).where(eq(authSessionsTable.userId,v.id));
  assert.equal((await request("/auth/me","GET",vt3)).status,401);
  assert.equal((await request("/settings/users/"+m.id,"PATCH",at,{role:"viewer"})).status,200);
  assert.equal((await request("/units","POST",mt,{})).status,403);
  const concurrent = await Promise.all([request("/settings/users/"+b.id,"DELETE",at),request("/settings/users/"+a.id,"DELETE",bt)]);
  assert.equal(concurrent.filter(r=>r.status===204).length,1,"only one concurrent administrator deletion can succeed");
  assert.ok(concurrent.every(r=>[204,401,403].includes(r.status)));
  const deleted = concurrent[0].status===204 ? bt : at;
  assert.equal((await request("/auth/me","GET",deleted)).status,401);
  const wrong = await request("/auth/login","POST",undefined,{username:m.username,password:"wrong"});
  const missing = await request("/auth/login","POST",undefined,{username:"unknown-"+tag,password:"wrong"});
  assert.equal(wrong.status,401); assert.equal(missing.status,401);
  assert.deepEqual(await wrong.json(),await missing.json());
  // Ten attempts in one minute must be limited across two independent HTTP servers.
  const target = "limit-"+randomUUID();
  const second = app.listen(0,"127.0.0.1");
  await new Promise<void>(resolve=>second.once("listening",resolve));
  try {
    const addr=second.address(); if (!addr || typeof addr==="string") throw new Error("Missing second address");
    // The database bucket is shared; use concurrent attempts to avoid a minute boundary.
    const statuses=await Promise.all(Array.from({length:12},(_,i)=>fetch((i%2?base:"http://127.0.0.1:"+addr.port+"/api")+"/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username:target,password:"wrong"})}).then(r=>r.status)));
    assert.ok(statuses.includes(429),"shared throttling must reject excess attempts");
    assert.ok(statuses.every(n=>n===401||n===429));
  } finally { await new Promise<void>(resolve=>second.close(()=>resolve())); }
  console.log("PASS: session revocation, password change, expiry, role downgrade, admin concurrency and login throttling");
} finally {
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  await pool.end();
}
