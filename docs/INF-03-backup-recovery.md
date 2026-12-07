# INF-03 — Backup and recovery control

Status: draft, not production-approved. Production backup and restore acceptance are deliberately deferred until PRT/SEC/PER/QA gates pass and the production release is identified.

## Proposed operating policy (requires operator approval)

- Proposed RPO: 24 hours; RTO: 4 hours, subject to actual recovery drill and provider limits.
- Confirm Neon plan, point-in-time recovery window, database/branch identity, storage capacity, retention and pricing. No plan upgrade or deletion without approval.
- Retain encrypted backups outside Git and outside the production database. Proposed retention: 7 daily, 4 weekly, 3 monthly; verify capacity and legal requirements before implementation.
- Restrict backup credentials and destination access to authorized operators; credentials stay in approved secret storage, never in the repository, CI artifacts, logs or command history.
- Record UTC capture time, app commit, migration journal, source database identity, checksum, encryption/access information, and backup/restore verification result without recording credentials or financial records in the issue.
- For a consistent backup, use provider snapshots/PITR or a consistent PostgreSQL logical dump. Capture attachment data and migration history, and document any required non-database configuration separately.

## Restore drill and acceptance

1. Select a verified recovery point and approved isolated target with adequate capacity. Never restore over production.
2. Verify encrypted backup checksum and access controls. Restore into a new isolated database with the compatible PostgreSQL version. Refuse existing targets.
3. Compare schema, migrations, table counts and content fingerprints, sequence state, attachments, trial balance, ledger projections, cash/bank balances, tenant receivables, allocations, cheques and financial periods.
4. Run the exact application commit against the isolated target, with isolated credentials and no production URLs. Run financial, security and browser regression tests and record actual RPO/RTO.
5. Do not promote the restored target until a separate operator decision approves cutover, freeze, final reconciliation and recovery plan. Retain source and backup; no destructive cleanup to bypass limits.

## Rollback

A code rollback is not a database rollback. Identify last known good frontend/API commit, compare its expected schema to the live schema and verify the actual deployed SHA. Only backward-compatible code rollback is allowed automatically after approval. If an already-applied migration cannot be safely reversed, stop and use the approved recovery/cutover plan rather than applying an unreviewed down migration. Never overwrite production as a test.

## Automated evidence

The INF isolated restore regression workflow creates synthetic records on PostgreSQL 16, dumps the source, restores to a new disposable database, compares every public/Drizzle table and sequence, then runs the schema guard and ledger reconciliation. It refuses non-CI database URLs and existing restore targets. The fixture-only backup is never uploaded or retained. This does not prove production backup retention, RTO, RPO or restore compatibility with actual production data.

## Production release gate

Before final approval, document: approved retention and RPO/RTO; exact release SHA; verified production backup destination and permissions; checksum or provider restore-point ID; successful isolated recovery test; reconciliation results; cutover/rollback owner and approval. Production backup and restore have not been performed by this PR.
