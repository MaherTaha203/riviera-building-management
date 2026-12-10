// ---------------------------------------------------------------------------
// reconcile-ledger — read-only integrity check over the financial ledger
// (Architecture Freeze v1.0, §21/§25). Recomputes every account balance from
// financial_movements and reports it, and flags anything that would break an
// invariant. It writes nothing.
//
// Checks:
//   * per-account projected balance = opening + Σ(credit) − Σ(debit)  [posted]
//   * movements with a NULL period (allowed for now; will be tightened later)
//   * movements whose amount is negative (should be impossible: CHECK + sign
//     carried by direction) — reported if ever seen
//   * reversal linkage: every reverses_id points to an existing movement
//
// Usage (needs DATABASE_URL):
//   pnpm --filter @workspace/scripts run reconcile:ledger
// ---------------------------------------------------------------------------
import { pool } from "@workspace/db";

async function main() {
  console.log("reconcile-ledger — ledger integrity & balance projection (read-only)\n");

  const { rows: balances } = await pool.query<{ id: number; kind: string; name: string; opening: string; credit: string; debit: string; balance: string }>(
    `select a.id, a.kind, a.name,
            a.opening_balance_ils as opening,
            coalesce(sum(m.amount_ils) filter (where m.direction='credit' and m.status='posted'),0) as credit,
            coalesce(sum(m.amount_ils) filter (where m.direction='debit'  and m.status='posted'),0) as debit,
            a.opening_balance_ils
              + coalesce(sum(m.amount_ils) filter (where m.direction='credit' and m.status='posted'),0)
              - coalesce(sum(m.amount_ils) filter (where m.direction='debit'  and m.status='posted'),0) as balance
       from accounts a
       left join financial_movements m on m.account_id = a.id
      group by a.id, a.kind, a.name, a.opening_balance_ils
      order by a.id`,
  );

  if (balances.length === 0) {
    console.log("  (no accounts yet)");
  } else {
    console.log("  Account balances (projected from the ledger):");
    for (const b of balances) {
      console.log(`   #${b.id} [${b.kind}] ${b.name.padEnd(24)} opening ${Number(b.opening).toFixed(2)}  +${Number(b.credit).toFixed(2)}  -${Number(b.debit).toFixed(2)}  = ${Number(b.balance).toFixed(2)}`);
    }
  }

  const [{ rows: movCount }, { rows: nullPeriod }, { rows: negAmount }, { rows: badRev }, { rows: unbalanced }] = await Promise.all([
    pool.query(`select count(*)::int as n from financial_movements`),
    pool.query(`select count(*)::int as n from financial_movements where period_id is null`),
    pool.query(`select count(*)::int as n from financial_movements where amount_ils < 0`),
    pool.query(`select count(*)::int as n from financial_movements r where r.reverses_id is not null and not exists (select 1 from financial_movements o where o.id = r.reverses_id)`),
    // Double-entry invariant (Phase 2): every journal-entry group must net to
    // zero in signed ILS (credit +, debit −). Legacy single-leg rows carry a
    // NULL entry_id and are excluded.
    pool.query(`select count(*)::int as n from (
        select entry_id
          from financial_movements
         where entry_id is not null and status = 'posted'
         group by entry_id
        having abs(coalesce(sum(case when direction='credit' then amount_ils else -amount_ils end),0)) >= 0.005
      ) g`),
  ]);

  console.log(`\n  Movements: ${(movCount[0] as any).n} total`);
  const issues: string[] = [];

  // ── Receivable control account vs its sub-ledger ──────────────────────────
  //
  // Account 1100 is the control account for tenant receivables, and rent_charges
  // is the sub-ledger behind it. Nothing tied the two together, so they could
  // drift indefinitely without a single check going red — and they had: the
  // control account read −106,676.43 while the sub-ledger said +161,000 was
  // owed.
  //
  // That gap is not corruption. Every charge credits 1100 and every receipt
  // debits it, including receipts taken before any charge existed, so the
  // account legitimately holds receivables and tenant advances at once. The
  // aggregate identity is:
  //
  //   control balance = outstanding charges − unallocated tenant credit
  //
  // It is REPORTED here, not asserted, and deliberately so: a database can
  // legitimately hold sub-ledger rows that predate the ledger (historical data
  // loaded before the bridges existed) and ledger rows whose source has since
  // been deleted, and both make the aggregate differ for reasons that are not
  // drift. Asserting it would mean a check that is red for correct data, which
  // is a check nobody trusts. The strict form of this identity is asserted in
  // the acceptance smoke, which builds its scenario coherently through the
  // real lib functions and scopes the comparison to one tenant.
  //
  // What IS asserted below is the per-charge bridge identity, which is true of
  // every correct charge regardless of what else is in the database: a charge
  // that has been posted must sit on the control account for exactly its own
  // amount — its full amount, never net of what the tenant has paid, because a
  // charge is a debt the moment it is generated and payments are matched
  // against it rather than deducted from it. A cancelled charge must net to
  // zero. A violation is always a defect, and it names the charge.
  const [ctl, subLedger, unallocated, orphanReceipts, orphanSources, chargeBridge, unbridgedCharges] = await Promise.all([
    pool.query(`select coalesce(sum(case when fm.direction='credit' then fm.amount_ils else -fm.amount_ils end), 0)::numeric as bal
                  from financial_movements fm join accounts a on a.id = fm.account_id
                 where a.code = '1100' and fm.status = 'posted'
                   and (fm.source_type <> 'receipt'     or exists (select 1 from receipt_vouchers rv where rv.id = fm.source_id))
                   and (fm.source_type <> 'rent_charge' or exists (select 1 from rent_charges rc    where rc.id = fm.source_id))`),
    pool.query(`select coalesce(sum(amount_ils - allocated_ils), 0)::numeric as due
                  from rent_charges where status <> 'cancelled'`),
    // Receipts with a live cash effect (non-cheque, or a cleared cheque), less
    // whatever receipt_allocations has already applied to a charge.
    pool.query(`select coalesce(sum(coalesce(s.settlement_ils+s.unallocated_booked_ils,rv.amount_ils)), 0)::numeric
                     - coalesce((select sum(ra.amount_ils) from receipt_allocations ra), 0)::numeric as credit
                  from receipt_vouchers rv
                  left join cheques c on c.receipt_voucher_id = rv.id
                  left join receipt_contract_settlements s on s.receipt_voucher_id=rv.id
                 where (rv.payment_method <> 'cheque' or c.status = 'cleared') and not exists(select 1 from financial_movements r0 join financial_movements o0 on o0.id=r0.reverses_id where o0.source_type='receipt' and o0.source_id=rv.id and o0.idempotency_key like 'scoped-receipt:%' and r0.reason like 'scoped-void:%' and r0.status='posted')`),
    pool.query(`select count(*)::int as n, coalesce(sum(amount_ils), 0)::numeric as total
                  from receipt_vouchers where tenant_id is null`),
    pool.query(`select count(*)::int as n,
                       coalesce(sum(net), 0)::numeric as net_on_1100
                  from (
                    select fm.source_id,
                           sum(case when fm.direction='credit' then fm.amount_ils else -fm.amount_ils end) as net
                      from financial_movements fm join accounts a on a.id = fm.account_id
                     where a.code = '1100' and fm.status = 'posted' and fm.source_type = 'receipt'
                       and not exists (select 1 from receipt_vouchers rv where rv.id = fm.source_id)
                     group by fm.source_id
                  ) g`),
    // Per-charge bridge identity: a posted charge sits on 1100 for its own
    // full amount (cancelled → zero). Only charges that HAVE postings are
    // compared, so pre-ledger history is not reported as a defect.
    pool.query<{ id: number; status: string; amount: string; net: string; expected: string }>(
      `select rc.id, rc.status, rc.amount_ils as amount, p.net,
              (case when rc.status = 'cancelled' then 0 else rc.amount_ils end)::numeric as expected
         from rent_charges rc
         join (
           select fm.source_id,
                  sum(case when fm.direction='credit' then fm.amount_ils else -fm.amount_ils end) as net
             from financial_movements fm join accounts a on a.id = fm.account_id
            where a.code = '1100' and fm.status = 'posted' and fm.source_type = 'rent_charge'
            group by fm.source_id
         ) p on p.source_id = rc.id
        where abs(p.net - (case when rc.status = 'cancelled' then 0 else rc.amount_ils end)) >= 0.005
        order by rc.id`,
    ),
    pool.query(`select count(*)::int as n, coalesce(sum(rc.amount_ils), 0)::numeric as total
                  from rent_charges rc
                 where rc.status <> 'cancelled'
                   and not exists (
                     select 1 from financial_movements fm join accounts a on a.id = fm.account_id
                      where a.code = '1100' and fm.status = 'posted'
                        and fm.source_type = 'rent_charge' and fm.source_id = rc.id)`),
  ]);

  const controlBal = Number(ctl.rows[0].bal);
  const due = Number(subLedger.rows[0].due);
  const credit = Number(unallocated.rows[0].credit);
  const residual = Math.round((controlBal - (due - credit)) * 100) / 100;

  console.log("\n  Receivable control (1100) vs rent_charges sub-ledger:");
  console.log(`   outstanding charges        ${due.toFixed(2)}`);
  console.log(`   unallocated tenant credit  ${credit.toFixed(2)}`);
  console.log(`   expected control balance   ${(due - credit).toFixed(2)}`);
  console.log(`   actual control balance     ${controlBal.toFixed(2)}`);
  if (Number(orphanReceipts.rows[0].n) > 0) {
    console.log(`   · ${orphanReceipts.rows[0].n} receipt(s) totalling ${Number(orphanReceipts.rows[0].total).toFixed(2)} are recorded against NO tenant`);
    console.log("     (they post to the tenant receivable but belong to nobody, so they");
    console.log("      reduce no one's balance and appear on no tenant's statement)");
  }
  const orphanN = Number(orphanSources.rows[0].n);
  if (orphanN > 0) {
    const orphanNet = Number(orphanSources.rows[0].net_on_1100);
    console.log(`   · ${orphanN} receipt source(s) post to 1100 with no voucher row, net ${orphanNet.toFixed(2)} (excluded above)`);
    if (Math.abs(orphanNet) >= 0.005) {
      console.log("     a deleted voucher should leave its entry AND its reversal, netting to");
      console.log("     zero — a non-zero net means postings outlived their voucher, unless");
      console.log("     these are the ledger smoke's synthetic voucher ids (9001+)");
    }
  }
  console.log(`   residual                   ${residual.toFixed(2)}${Math.abs(residual) < 0.005 ? " ✓" : "  (reported, not asserted — the notes below account for it)"}`);

  const unbridgedN = Number((unbridgedCharges.rows[0] as { n: number }).n);
  if (unbridgedN > 0) {
    console.log(`   · ${unbridgedN} live charge(s) totalling ${Number((unbridgedCharges.rows[0] as { total: string }).total).toFixed(2)} have no accrual posting on 1100`);
    console.log("     (expected for charges that predate the ledger bridges; a NEW one means");
    console.log("      a charge was created without its accrual entry — the whole residual");
    console.log("      above is normally the sum of these and the orphan sources)");
  }

  console.log("\n  Per-charge bridge identity (posted charge == its own full amount on 1100):");
  if (chargeBridge.rows.length === 0) {
    console.log(`   ✓ every posted charge agrees with its accrual entry`);
  } else {
    for (const r of chargeBridge.rows) {
      console.log(`   ✗ charge #${r.id} [${r.status}] amount ${Number(r.amount).toFixed(2)} → posted ${Number(r.net).toFixed(2)} (expected ${Number(r.expected).toFixed(2)})`);
    }
    issues.push(`${chargeBridge.rows.length} charge(s) do not sit on account 1100 for their own amount (listed above)`);
  }

  // REL-F04: compare live transfer documents independently against each
  // account/source net posting. A deleted transfer must net to zero, while
  // each surviving transfer must debit exactly the source and credit exactly
  // the destination. Do not repair balances or ignore offsetting source errors.
  const transferDrift = await pool.query<{source_id: number; account_id: number; expected: string; actual: string}>(`
    with expected as (
      select id as source_id, from_account_id as account_id, -amount_ils as net from transfers
      union all
      select id, to_account_id, amount_ils from transfers
    ), actual as (
      select source_id, account_id,
        sum(case when direction='credit' then amount_ils else -amount_ils end) as net
      from financial_movements
      where source_type='transfer' and status='posted'
      group by source_id, account_id
    )
    select coalesce(e.source_id,a.source_id) as source_id,
      coalesce(e.account_id,a.account_id) as account_id,
      coalesce(e.net,0) as expected, coalesce(a.net,0) as actual
    from expected e full outer join actual a
      on e.source_id=a.source_id and e.account_id=a.account_id
    where coalesce(e.net,0)<>coalesce(a.net,0)
  `);
  for (const row of transferDrift.rows) {
    issues.push(`transfer #${row.source_id} account #${row.account_id}: expected ${row.expected}, posted ${row.actual}`);
  }
  const bankMirrorDrift = await pool.query<{id: number}>(`
    select b.id from bank_accounts b
    left join accounts a on a.legacy_bank_account_id=b.id and a.kind='bank'
    where a.id is null
  `);
  for (const row of bankMirrorDrift.rows) issues.push(`bank #${row.id} has no bank ledger mirror`);
  console.log(`  Bank/transfer bridge: ${bankMirrorDrift.rows.length} missing mirrors; ${transferDrift.rows.length} mismatched transfer legs.`);

  if ((nullPeriod[0] as any).n > 0) console.log(`  · ${(nullPeriod[0] as any).n} movement(s) have no period (allowed until period assignment is enabled)`);
  if ((negAmount[0] as any).n > 0) issues.push(`${(negAmount[0] as any).n} movement(s) have a negative amount_ils (invariant violation)`);
  if ((badRev[0] as any).n > 0) issues.push(`${(badRev[0] as any).n} reversal(s) point to a missing original movement`);
  if ((unbalanced[0] as any).n > 0) issues.push(`${(unbalanced[0] as any).n} journal entry group(s) do not balance (Σ signedDelta ≠ 0)`);

  if (issues.length === 0) {
    console.log("\n✓ No ledger integrity violations detected.");
    return 0;
  }
  console.log("\n✗ Integrity issues:");
  for (const i of issues) console.log(`  - ${i}`);
  return 1;
}

main()
  .then(async (code) => { await pool.end().catch(() => {}); process.exit(code ?? 0); })
  .catch(async (err) => { console.error("reconcile-ledger failed:", err); await pool.end().catch(() => {}); process.exit(1); });
