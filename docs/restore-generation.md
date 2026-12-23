# Database restore and synchronization recovery

## External authority

`SYNC_HISTORY_FILE` points to an operator-controlled JSON ledger independent of PostgreSQL
and its backups. It contains an `active` flag and an ordered list of canonical UUIDv4 values
in `generations`. The last UUID is authoritative when active. The operator tool appends new
IDs and rejects reuse within the ledger. Protect the ledger and its audit history against
rollback. Mount its containing directory read-only to API replicas so atomic replacement is
visible. All replicas must observe the same authority.

Alembic revision `20261128_0004` adds the `sync_generation` witness and leaves it unbound.
The runtime role can only read it. Missing, malformed, sealed, unbound or mismatched state
blocks startup and readiness. Duplicate JSON fields are invalid even when one value
matches the database witness. Guarded requests on a running API receive
`503 sync_history_unavailable` when state cannot be verified.

PostgreSQL holds a shared transaction advisory lock across verification and each guarded
transaction. Binding and activation take the exclusive lock. Batched push verifies each
operation before its independent commit. A seal can interrupt a batch after a committed
prefix. Remaining stale requests cannot mutate a note, append an event, or write a receipt.

## Upgrade and initialization

Stop legacy servers and close ingress. Apply Alembic head with the migration connection.
Grant only witness read access to the runtime role using [the role SQL](../ops/postgres).
Create a protected directory on the maintenance host and use the migration connection:

```bash
export SYNC_HISTORY_FILE=/path/to/protected/history.json
python -m app.sync_history_admin initialize
python -m app.sync_history_admin bind --previous unbound
python -m app.sync_history_admin activate
```

Initialize only for a new ledger and verified unbound database. Restarts and compatible
migrations retain the existing ledger. Upgrade browser clients. Legacy callers that omit the
new header receive an explicit refusal on guarded endpoints.

## Database restore

1. Close ingress and stop or drain all API replicas, migration jobs and background writers.
   Preserve the former primary and its recoverable transactions. Keep the external ledger
   outside every PostgreSQL restore.
2. Run `python -m app.sync_history_admin rotate` on the current external ledger. This seals
   traffic and appends a fresh UUID. After interruption, inspect and resume the sealed
   transition. Keep ingress closed while the target is uncertain.
3. Restore in isolation. Check database identity, recovery point, Alembic revision, runtime
   grants, and available receipts. With the **restore target's migration connection**, run
   `python -m app.sync_history_admin bind --previous <restored-uuid>`. Use
   `--previous unbound` only for a verified pre-generation backup.
4. Run `python -m app.sync_history_admin activate` against the same target. Start the
   upgraded API with its runtime connection and read-only ledger. Verify readiness,
   stale/legacy refusals with no writes, and current-generation sync before admitting traffic.
5. Preserve recovery evidence. A rollback to a different history requires a new generation.
   Never reactivate an earlier ledger entry.

An out-of-band restore with the same database marker is indistinguishable from the previous
history. An external ledger rollback also defeats the fence. Restrict database restore and
routing privileges and use the controlled cutover above. Provider controls, replica draining,
ledger delivery and monitoring still require a staging rehearsal.

## Browser evidence and manual recovery

The browser keeps the UUID with the cursor and pinned window, and on every frozen submission.
An initialized workspace without a generation enters recovery. A mismatch quarantines the old
workspace across reloads and stops push, pull, and online conflict resolution. It preserves
old notes, pending edits, payloads, recorded acknowledgements and conflicts.

Download the recovery bundle from the warning. It can contain private text but contains no
auth token. The optional online verification includes the new-generation snapshot and surviving
receipts for exact submitted payloads. These are separate reads in the same generation.
A surviving receipt proves its recorded outcome, even if a later operation changed the note.

| Evidence | Meaning |
| --- | --- |
| Draft without submission evidence | Never submitted. A new operation requires deliberate review. |
| Frozen payload without terminal result | Outcome unknown. Preserve its original ID and payload. |
| Local acknowledgement without confirmed receipt | Survival uncertain. Compare the restored state and remaining backups. |
| Exact owner-scoped surviving receipt | The recorded outcome survived. Its outcome determines whether a change applied. |

Use a fresh browser profile for manual reconciliation and keep the quarantined workspace.
There is no in-place reset or automatic replay. Use fresh operation IDs and current versions
only for changes deliberately recreated after review. A matching note body cannot prove
historical causation. A missing receipt cannot prove a write never ran. Acknowledged edits
missing from both backups and local evidence require a separate authoritative copy or journal.
Exactly-once execution applies within available deduplication history.
If the restored backup predates account creation, normal authentication cannot open the
old account's workspace. Preserve the browser profile for a verified account recovery.

Run `bash scripts/check-staging-db` for local PostgreSQL verification.
[API contract](synchronization.md) · [Release gates](production-readiness.md)
