# REC-INT-11 historical schedule rebase (HOLD)

This is a session-local maintenance helper, not a migration. No live manifest,
customer data, or credentials are committed. Only isolated synthetic regression
is wired to CI. Do not execute on production without a current backup, exact
reviewed manifest, successful current-data rehearsal, and an explicitly
designated approving actor. No identity is inferred from prior plan authors.

The helper preserves original cash/bank movements, original receipt records,
net rent recognition per accounting date, and old accrual rows (append reversals
and cancel, with original allocations preserved in audit). It requires a fully
accrued single-contract tenant, exact original collection evidence, no existing
scoped history or adjustments, and no closed periods. It creates a replacement
plan, posts recognition slices, attaches existing pending instruments through
new uncollected vouchers, adopts the cleared instrument and records exact FX.
It fails on stale revision, cheque number/date/status mismatch or ambiguous
original postings. No automatic execution is permitted.

Manifest rows: due, amount, receipt_id OR cheque_id; cheque rows additionally
require cheque_number, cheque_due, expected_status. Contract object requires
contract_id, currency, total, total_ils, expected_revision and rows. Payment
dates must be inside the contract; physical cheque dates remain unchanged.
The account identity is mandatory. A maintenance-only actor is NOT provisioned
by this PR, and no existing manager's identity may be attributed without approval.

Release gates: isolated synthetic CI; separately approved current-data rehearsal;
application API tests of subsequent credit release, cheque return/recollection,
report balances and repeated generation; then explicit production approval.
Current-data Neon rehearsal was not completed; no live financial rebase has run.

Additional regression: CI-only real HTTP calls after a synthetic rebase (edited ILS receipt, historical FX release/reapply, cheque return/recollection, pending collection and duplicate issuance). The ILS history validator requires complete exact reversal pairs and a single current receipt pair. No change to production authorization.
