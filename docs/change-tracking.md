# Change tracking and tombstones

This document describes the RelayNote Phase 2 database invariants used by bootstrap, pull, and
batched push. The HTTP contract is documented separately in `docs/synchronization.md`.

## Data model

`users.sync_sequence` is a non-negative `BIGINT` containing the latest committed sequence for that
user. It is a per-user counter, not a global counter.

`users.minimum_valid_cursor` is the smallest exclusive pull cursor still accepted for that user. It
defaults to zero and cannot exceed `sync_sequence`. No phase currently advances it automatically.

`note_changes` stores one row for each successful note mutation:

| Column | Meaning |
| --- | --- |
| `owner_id` | Owner and partition key |
| `sequence` | Monotonic per-user cursor |
| `note_id` | Changed note or tombstone |
| `note_version` | Note version produced by the mutation |
| `change_type` | `created`, `updated`, or `deleted` |
| `changed_at` | Informational UTC mutation timestamp |

The primary key is `(owner_id, sequence)`. Change records contain no title or note content. This
avoids duplicating sensitive plaintext and keeps the log small, but it means the log does not retain
historical note bodies. Phase 2B can coalesce repeated IDs and read their current note or tombstone
state. A composite foreign key from `(note_id, owner_id)` to the note table prevents a log row from
being placed in another user's change partition, even if application code is incorrect.

`notes.deleted_at` distinguishes active notes from tombstones. Deletion increments the note version,
sets `deleted_at` and `updated_at`, and clears `title` and `content`. The ID, owner, version, and
timestamps remain available for synchronization. Normal CRUD queries always require
`deleted_at IS NULL`, preventing accidental resurrection.

`sync_operations` stores one durable terminal result for each `(owner_id, operation_id)`. It keeps
the operation type, note ID, SHA-256 request fingerprint, outcome, and optional result version and
sequence. It deliberately has no note foreign key so a stable `not_found` result can be retained.
The fingerprint is computed from normalized input, but the operation table never stores note title
or content.

## Transaction and ordering invariant

Every create, update, and delete follows one transaction pattern:

```text
SELECT user row FOR UPDATE
increment users.sync_sequence
mutate note
insert note_changes using the new sequence and note version
COMMIT
```

The user-row lock is acquired before the note mutation, giving all same-user mutations the same lock
order and avoiding a note-row/user-row lock inversion. PostgreSQL releases row locks only when the
transaction commits or rolls back. Consequently:

- a later same-user mutation cannot allocate its sequence while an earlier mutation is uncommitted;
- after the earlier commit, the waiter observes the committed counter and receives the next value;
- after an earlier rollback, its counter increment, note write, and change row all disappear, so the
  value can be reused;
- mutations for different users can proceed independently.

A PostgreSQL `SEQUENCE`/`nextval()` is intentionally not used. Sequence allocations are not
transactional and can have gaps or an order different from transaction commit order. Timestamps are
also not an ordering key because equal values and clock behavior make them unsuitable as cursors.

The user row is a deliberate serialization point. It favors a small, explainable correctness model
over maximum same-user write throughput. That is appropriate for a notes workload; a future change
stream architecture can be considered only if measured workloads make this lock hot.

SQLite ignores `SELECT ... FOR UPDATE`. The default tests can verify sequence values, constraints,
ownership filtering, and atomic rollback, but only the PostgreSQL integration test can verify actual
blocking and commit-order serialization.

Phase 2B-2 push takes the same user-row lock before checking the operation ID. Each operation then
commits independently. An applied push atomically includes the note mutation, sequence increment,
change row, and durable operation result. A conflict or not-found push stores only its terminal
result and does not allocate a sequence. Identical concurrent submissions serialize on the lock, so
one commits and the waiter returns that stored result as a replay.

## Migration and bootstrap behavior

The Phase 2A migration preserves existing users and notes, initializes every user counter to zero,
and leaves existing notes active. It deliberately does not manufacture historical creation/update
events because their original commit order cannot be recovered.

Phase 2B-1 implements this initial bootstrap flow:

1. Read a consistent current snapshot for a new device.
2. Associate that snapshot with the user's current sequence.
3. Request only changes after that sequence.

The endpoint takes a shared lock on the same user row that mutations lock exclusively, ensuring the
notes and sequence represent one database state.

## Retention and deletion tradeoffs

RelayNote never automatically purges tombstones or change rows. The eventual retention policy must
define:

- how long offline devices may remain behind;
- the oldest cursor still accepted by the server;
- when a client must discard local state and perform a full resync;
- how tombstone and change-row deletion are coordinated;
- how backups and account deletion interact with retention promises.

Account deletion is the only current hard-delete path and cascades that user's notes and change
history. Clearing note plaintext at tombstone creation reduces retained content, but backups and
database replicas still require a separate operational deletion policy.

The existing DELETE endpoint has no expected-version parameter and remains unconditional for Phase
1 client compatibility. Phase 2B batched push deletes require a base version and return an explicit
conflict rather than silently choosing a winner.
