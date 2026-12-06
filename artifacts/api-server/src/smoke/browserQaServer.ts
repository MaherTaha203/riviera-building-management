// Test-only API server; refuses to start against any other database.
if (process.env.DATABASE_URL !== "postgres://ci:ci@localhost:5432/riviera_ci" || process.env.QA_ISOLATED !== "1") {
  throw new Error("Refusing non-CI browser acceptance database");
}
if (process.env.FX_AUTO !== "0") throw new Error("Disable external FX calls for isolated QA");
const { db, usersTable } = await import("@workspace/db");
const { hashPassword } = await import("../lib/hash");
const { default: app } = await import("../app");
await db.insert(usersTable).values({
  username:"qa-browser-admin",
  name:"QA-ISOLATED-ADMIN",
  role:"admin",
  passwordHash:await hashPassword("local-only-browser-fixture"),
});
app.listen(8099,"127.0.0.1",()=>console.log("Isolated browser API ready"));

// Explicit module marker for TypeScript top-level await.
export {};
