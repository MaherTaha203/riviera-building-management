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
