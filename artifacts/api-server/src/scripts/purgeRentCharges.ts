// ---------------------------------------------------------------------------
// purge-rent-charges — DELETE rent-charge accruals from the database so they
// can be re-generated from scratch, correctly.
//
// WHY THIS EXISTS (and why it is a delete, not a cancel)
// -----------------------------------------------------
// The live data carries charges accrued from wrong contract figures (a year's
// rent recorded as one period's rent, so a month was charged at the annual
// amount). Cancelling them is not enough for the operator's purpose: a
// cancelled charge stays visible in every charge list and statement forever,
// and the goal is for the periods to be as if they had never been accrued, so
// generation can start again from the corrected contracts. So this removes the
// `rent_charges` rows themselves.
//
// WHAT IT DOES, PER CHARGE
// ------------------------
//   1. reverses the charge's ledger accrual (clearChargeLedger → an offsetting
//      journal entry). The posted movements are NEVER deleted or mutated: the
//      ledger stays append-only (§15), and original + reversal = 0, so account
//      1100 and the rent-income account come back to where they were before the
//      charge existed, with the whole history still readable.
//   2. deletes the charge's `receipt_allocations`. The receipts themselves are
//      untouched — losing their allocation simply returns them to being an
//      unallocated tenant credit, which is what they must be while the tenant
//      has no accruals. FIFO re-allocates them on the next generation.
//   3. deletes the `rent_charges` row.
//   4. writes an `audit_log` entry recording the charge's id, contract, tenant,
//      period, amount, status and how much had been allocated, so the purge is
//      itself auditable and the deleted figures remain recoverable from the log.
//
// All of a tenant's work happens in ONE transaction holding that tenant's
// receivables advisory lock (the same lock receipt allocation and charge
// generation take), so a concurrent receipt can neither read a half-purged
// tenant nor allocate onto a charge being deleted.
//
// SAFETY
// ------
//   * Dry run by default. Writing needs BOTH --apply and --confirm.
//   * A pre-flight pass reports every blocker BEFORE anything is written:
//       - a charge whose accrual falls in a CLOSED financial period (its
//         reversal would be rejected, by design — D5). Reopen the period or
//         exclude the charge; nothing is purged while one is listed.
//       - a late-fee charge whose source rent charge is in the purge set (the
//         self-FK is RESTRICT): late fees are deleted before the rent charges
//         they penalize, and a late fee is reported if its source is NOT in the
//         set, because deleting the source would then be refused.
//   * Take a database snapshot first. This is irreversible.
//
// USAGE (needs DATABASE_URL pointing at the target database)
//   tsx src/scripts/purgeRentCharges.ts                       # dry run, all charges
//   tsx src/scripts/purgeRentCharges.ts --tenant=4            # dry run, one tenant
//   tsx src/scripts/purgeRentCharges.ts --contract=7          # dry run, one contract
//   tsx src/scripts/purgeRentCharges.ts --apply --confirm --actor=1
// ---------------------------------------------------------------------------
import { db, pool, rentChargesTable, receiptAllocationsTable, contractsTable, tenantsTable, usersTable, auditLogTable, financialPeriodsTable } from "@workspace/db";
import { and, eq, inArray, lte, gte, asc } from "drizzle-orm";
import { clearChargeLedger } from "../lib/chargeLedger";
import { lockTenantReceivables } from "../lib/receivables";

interface Target {
  id: number;
  contractId: number;
  contractNumber: string | null;
  tenantId: number;
  tenantName: string | null;
  kind: string;
  sourceChargeId: number | null;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  amountILS: number;
  allocatedILS: number;
  status: string;
}

function flag(name: string): string | null {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return null;
  const eq = hit.indexOf("=");
  return eq === -1 ? "" : hit.slice(eq + 1);
}

function intFlag(name: string): number | null {
  const raw = flag(name);
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer (got "${raw}")`);
  return n;
}

const APPLY = process.argv.includes("--apply");
const CONFIRM = process.argv.includes("--confirm");
const TENANT_ID = intFlag("tenant");
const CONTRACT_ID = intFlag("contract");
const ACTOR_ID = intFlag("actor");

const ils = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function loadTargets(): Promise<Target[]> {
  const conds = [];
  if (TENANT_ID != null) conds.push(eq(rentChargesTable.tenantId, TENANT_ID));
  if (CONTRACT_ID != null) conds.push(eq(rentChargesTable.contractId, CONTRACT_ID));
  const rows = await db
    .select({
      id: rentChargesTable.id,
      contractId: rentChargesTable.contractId,
      contractNumber: contractsTable.contractNumber,
      tenantId: rentChargesTable.tenantId,
      tenantName: tenantsTable.name,
      kind: rentChargesTable.kind,
      sourceChargeId: rentChargesTable.sourceChargeId,
      periodStart: rentChargesTable.periodStart,
      periodEnd: rentChargesTable.periodEnd,
      dueDate: rentChargesTable.dueDate,
      amountILS: rentChargesTable.amountILS,
      allocatedILS: rentChargesTable.allocatedILS,
      status: rentChargesTable.status,
    })
    .from(rentChargesTable)
    .leftJoin(contractsTable, eq(contractsTable.id, rentChargesTable.contractId))
    .leftJoin(tenantsTable, eq(tenantsTable.id, rentChargesTable.tenantId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(rentChargesTable.tenantId), asc(rentChargesTable.periodStart), asc(rentChargesTable.id));
  return rows.map((r) => ({
    ...r,
    amountILS: Number(r.amountILS),
    allocatedILS: Number(r.allocatedILS),
  }));
}

/** The closed financial period covering a date, if any. */
async function closedPeriodFor(txnDate: string): Promise<string | null> {
  const [p] = await db
    .select({ label: financialPeriodsTable.label, status: financialPeriodsTable.status })
    .from(financialPeriodsTable)
    .where(and(lte(financialPeriodsTable.startDate, txnDate), gte(financialPeriodsTable.endDate, txnDate)))
    .limit(1);
  return p && p.status === "closed" ? p.label : null;
}

async function main() {
  console.log(`purge-rent-charges — delete rent-charge accruals for clean re-generation${APPLY && CONFIRM ? " [--apply --confirm]" : " (dry run)"}`);
  console.log(`  scope: ${TENANT_ID != null ? `tenant #${TENANT_ID}` : CONTRACT_ID != null ? `contract #${CONTRACT_ID}` : "ALL tenants / ALL contracts"}\n`);

  const targets = await loadTargets();
  if (targets.length === 0) {
    console.log("No rent charges match the scope — nothing to do.");
    return;
  }

  // ---- report -----------------------------------------------------------
  const byTenant = new Map<number, Target[]>();
  for (const t of targets) {
    const list = byTenant.get(t.tenantId) ?? [];
    list.push(t);
    byTenant.set(t.tenantId, list);
  }

  let totalAmount = 0;
  let totalAllocated = 0;
  console.log(`Will DELETE ${targets.length} rent charge(s) across ${byTenant.size} tenant(s):\n`);
  for (const [tenantId, list] of byTenant) {
    const name = list[0].tenantName ?? "(tenant without a name)";
    const amt = list.reduce((s, c) => s + c.amountILS, 0);
    const alloc = list.reduce((s, c) => s + c.allocatedILS, 0);
    totalAmount += amt;
    totalAllocated += alloc;
    console.log(`  tenant #${tenantId} — ${name}: ${list.length} charge(s), ${ils(amt)} ILS accrued, ${ils(alloc)} ILS allocated`);
    for (const c of list) {
      console.log(
        `      · #${String(c.id).padEnd(5)} ${c.kind.padEnd(8)} ${c.periodStart} → ${c.periodEnd}` +
        `  ${ils(c.amountILS).padStart(12)} ILS  allocated ${ils(c.allocatedILS).padStart(12)}  [${c.status}]` +
        `  contract ${c.contractNumber ?? `#${c.contractId}`}`,
      );
    }
  }
  console.log(`\n  total accrued being removed : ${ils(totalAmount)} ILS`);
  console.log(`  receipt allocations released: ${ils(totalAllocated)} ILS (those receipts become unallocated tenant credit again)`);

  // ---- pre-flight blockers ---------------------------------------------
  const blockers: string[] = [];
  const ids = new Set(targets.map((t) => t.id));

  for (const c of targets) {
    if (c.status === "cancelled") continue; // no live accrual to reverse
    const closed = await closedPeriodFor(c.dueDate);
    if (closed) blockers.push(`charge #${c.id} (${c.periodStart}, due ${c.dueDate}) accrues into CLOSED period «${closed}» — its reversal would be rejected`);
  }
  for (const c of targets) {
    if (c.kind === "late_fee" && c.sourceChargeId != null && !ids.has(c.sourceChargeId)) {
      blockers.push(`charge #${c.id} is a late fee on charge #${c.sourceChargeId}, which is NOT in this scope — widen the scope or the delete will be refused`);
    }
  }
  // A charge outside the scope may still point at one inside it.
  const sourcesOutside = await db
    .select({ id: rentChargesTable.id, sourceChargeId: rentChargesTable.sourceChargeId })
    .from(rentChargesTable)
    .where(inArray(rentChargesTable.sourceChargeId, [...ids]));
  for (const r of sourcesOutside) {
    if (!ids.has(r.id)) blockers.push(`charge #${r.id} (outside this scope) is a late fee on charge #${r.sourceChargeId} inside it — deleting #${r.sourceChargeId} would be refused`);
  }

  if (blockers.length > 0) {
    console.log(`\n✗ ${blockers.length} blocker(s) — nothing was purged:`);
    for (const b of blockers) console.log(`    · ${b}`);
    console.log("\nResolve these first (reopen the period, or widen/narrow the scope), then run again.");
    process.exitCode = 1;
    return;
  }
  console.log("\n✓ pre-flight clean: no closed-period accruals, no dangling late-fee references");

  if (!(APPLY && CONFIRM)) {
    console.log("\nDry run — nothing was written. Re-run with --apply --confirm --actor=<userId> to purge.");
    return;
  }

  // ---- apply ------------------------------------------------------------
  if (ACTOR_ID == null) throw new Error("--actor=<userId> is required with --apply (the purge is written to audit_log under that user)");
  const [actor] = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).where(eq(usersTable.id, ACTOR_ID));
  if (!actor) throw new Error(`--actor=${ACTOR_ID} is not an existing user`);

  console.log(`\nPurging as user #${actor.id} (${actor.name})…`);
  let deleted = 0;
  for (const [tenantId, list] of byTenant) {
    await db.transaction(async (tx) => {
      await lockTenantReceivables(tx, tenantId);
      // Late fees first: rent_charges.source_charge_id is RESTRICT, so a
      // penalty must go before the charge it penalizes.
      const ordered = [...list].sort((a, b) => (a.kind === "late_fee" ? -1 : 0) - (b.kind === "late_fee" ? -1 : 0));
      for (const c of ordered) {
        if (c.status !== "cancelled") await clearChargeLedger(tx, c.id);
        await tx.delete(receiptAllocationsTable).where(eq(receiptAllocationsTable.rentChargeId, c.id));
        await tx.delete(rentChargesTable).where(eq(rentChargesTable.id, c.id));
        await tx.insert(auditLogTable).values({
          action: "purge",
          entityType: "rent_charge",
          entityId: c.id,
          userId: actor.id,
          userName: actor.name,
          details: JSON.stringify({
            reason: "purged for clean re-generation from corrected contracts",
            contractId: c.contractId,
            contractNumber: c.contractNumber,
            tenantId: c.tenantId,
            kind: c.kind,
            periodStart: c.periodStart,
            periodEnd: c.periodEnd,
            dueDate: c.dueDate,
            amountILS: c.amountILS.toFixed(2),
            allocatedILS: c.allocatedILS.toFixed(2),
            status: c.status,
            ledgerAccrualReversed: c.status !== "cancelled",
          }),
        });
        deleted++;
      }
    });
    console.log(`  · tenant #${tenantId} — ${list.length} charge(s) purged`);
  }

  console.log(`\n✓ ${deleted} rent charge(s) deleted; their ledger accruals reversed (not deleted) and every removal recorded in audit_log.`);
  console.log("  Next: confirm the remaining contracts carry the right amount and rent_basis, then re-generate charges per contract.");
}

main()
  .catch((err) => {
    console.error("\n✗ purge-rent-charges failed — the transaction was rolled back:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
