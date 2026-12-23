# Synchronization protocol

RelayNote uses consistent bootstrap, metadata-only pull and idempotent batched push.

## History generation

Bootstrap returns the authoritative `generation`. Persist it with the cursor and pass that
UUID as `X-RelayNote-Sync-Generation` on pull, push and every note route, including hydration
and legacy note mutations. Bearer authentication remains required. Missing or malformed
headers return `428 sync_generation_required`. Stale headers return
`409 sync_generation_mismatch` with the server `generation` in `detail`. Never adopt it
for an old queue or cursor.

`POST /api/v1/sync/recovery/receipts` accepts 1–50 push operation envelopes with the
current generation. It returns `{"receipts":[...]}` for exact owner and payload matches.
It writes nothing and allocates no sequences. Omitted results remain uncertain.
[Recovery runbook](restore-generation.md)

## Chosen event strategy

RelayNote uses metadata-only events plus explicit current-state retrieval. A change event contains:

- authoritative per-user `sequence`;
- `note_id`;
- the resulting `note_version`;
- `change_type` (`created`, `updated`, or `deleted`);
- `changed_at`.

It never contains title/content. The change table does not store immutable historical note bodies,
so joining an old event to the current note would mislabel current content as historical content.
For `created` or `updated`, a client may fetch `GET /api/v1/notes/{note_id}`; that response is
explicitly current state and may have a later version. Clients can coalesce repeated note IDs before
fetching state. For `deleted`, the event is the tombstone instruction and note GET returns `404`.

This avoids duplicating plaintext and requires no migration, but it may require extra current-state
requests and cannot reconstruct historical bodies.

## Device bootstrap

```http
GET /api/v1/sync/bootstrap
Authorization: Bearer <access-token>
```

Example response:

```json
{
  "generation": "31316400-740d-4d32-bfee-9fd68022b9f5",
  "snapshot_sequence": 42,
  "notes": [
    {
      "id": "fa61fbda-27ac-4f7e-9c9b-69e692fd09e7",
      "title": "Packing list",
      "content": "Passport",
      "version": 3,
      "created_at": "2026-11-20T18:00:00Z",
      "updated_at": "2026-11-20T18:05:00Z"
    }
  ]
}
```

The service acquires PostgreSQL `FOR SHARE` on the authenticated user's row before refreshing the
counter and reading active notes. All note mutations acquire `FOR UPDATE` on that same row before
writing. Therefore an earlier mutation commits before bootstrap reads, while later mutations wait
until the notes and sequence have been materialized. The read transaction commits before returning.

Pre-Phase-2A active notes are included even though they have no historical change rows. The device
stores the complete snapshot and begins future pulls after `snapshot_sequence`.

Bootstrap is all-or-error, not offset-paginated across multiple database snapshots. It returns
`413 bootstrap_too_large` if it would include more than 500 notes or serialize above 5 MiB. A future
server-side snapshot token/exported-snapshot design is required before supporting larger accounts.

## Incremental pull

First page:

```http
GET /api/v1/sync/changes?after_sequence=10&limit=50
Authorization: Bearer <access-token>
X-RelayNote-Sync-Generation: 31316400-740d-4d32-bfee-9fd68022b9f5
```

Example response:

```json
{
  "changes": [
    {
      "sequence": 11,
      "note_id": "fa61fbda-27ac-4f7e-9c9b-69e692fd09e7",
      "note_version": 4,
      "change_type": "updated",
      "changed_at": "2026-11-20T18:10:00Z"
    }
  ],
  "next_sequence": 11,
  "snapshot_sequence": 42,
  "has_more": true
}
```

Later pages reuse the returned bound:

```http
GET /api/v1/sync/changes?after_sequence=11&limit=50&snapshot_sequence=42
```

The query is always owner-scoped and reads:

```text
sequence > after_sequence
sequence <= snapshot_sequence
ORDER BY sequence ASC
LIMIT limit + 1
```

Each pull page briefly takes the same `FOR SHARE` user-row barrier used by bootstrap. This waits for
earlier mutations and prevents a later mutation from splitting the captured upper bound from its
bounded change query. The lock is released before the response is returned.

Semantics:

- `after_sequence` is exclusive and must be non-negative.
- `limit` is between 1 and 100; its default is 100.
- Omitting `snapshot_sequence` starts a new pull round and captures the current committed counter.
- Reusing it freezes the upper bound across pages.
- `next_sequence` is the last returned sequence, or the input cursor for an empty page.
- `has_more` means another event exists within the pinned window.
- Writes above the bound are returned by the next pull round.
- A negative/type-invalid cursor is `422`.
- A cursor ahead of the server is `409 future_cursor`.
- A snapshot bound behind `after_sequence` is `422 invalid_sync_window`.

## Batched push

```http
POST /api/v1/sync/push
Authorization: Bearer <access-token>
X-RelayNote-Sync-Generation: 31316400-740d-4d32-bfee-9fd68022b9f5
Content-Type: application/json
```

Example request:

```json
{
  "operations": [
    {
      "operation_id": "c6a864fe-4142-42c7-8901-dce7905b05dc",
      "type": "create",
      "note_id": "b1d90b0e-cc89-41f8-a9d2-e4b96b716845",
      "title": "Offline draft",
      "content": "Created before reconnecting"
    },
    {
      "operation_id": "3c969668-6b05-46b5-bba8-9e3a0fe312e2",
      "type": "update",
      "note_id": "fa61fbda-27ac-4f7e-9c9b-69e692fd09e7",
      "base_version": 4,
      "content": "Edited offline"
    },
    {
      "operation_id": "bd10a7cf-8e5d-4a7f-b428-e9bc2cf16f25",
      "type": "delete",
      "note_id": "c587b0ec-afd3-44d0-af4b-c6badbe6feea",
      "base_version": 2
    }
  ]
}
```

Example response:

```json
{
  "results": [
    {
      "operation_id": "c6a864fe-4142-42c7-8901-dce7905b05dc",
      "outcome": "applied",
      "note_version": 1,
      "sync_sequence": 43,
      "replayed": false
    },
    {
      "operation_id": "3c969668-6b05-46b5-bba8-9e3a0fe312e2",
      "outcome": "conflict",
      "note_version": 5,
      "sync_sequence": null,
      "replayed": false
    },
    {
      "operation_id": "bd10a7cf-8e5d-4a7f-b428-e9bc2cf16f25",
      "outcome": "not_found",
      "note_version": null,
      "sync_sequence": null,
      "replayed": false
    }
  ]
}
```

Request rules:

- a batch contains 1–50 operations;
- `operation_id` and `note_id` are client-generated UUIDs;
- create requires a nonblank title, accepts optional content, and forbids `base_version`;
- update requires `base_version` plus at least one non-null title/content field;
- delete requires `base_version` and forbids title/content;
- unknown fields and duplicate operation IDs in one batch are rejected;
- any structural error returns `422` before service processing, so none of the batch runs.

Operations are evaluated in submitted order. Each operation has its own transaction and durable
terminal result. A version conflict or not-found result does not stop later operations. An applied
operation increments the note version exactly once and atomically commits the note mutation, change
row, sequence increment, and operation result. Conflict and not-found outcomes commit only their
operation result and never consume a sequence.

Outcome rules:

- create of an unused UUID is `applied` at version 1;
- create of the caller's existing active note or tombstone is `conflict` with its current version;
- create when another user owns the global UUID is `not_found` with no version disclosure;
- update/delete of a missing, deleted, or other-user note is `not_found`;
- update/delete with a stale base version is `conflict` with the then-current owned version;
- no conflict is automatically merged or overwritten.

For idempotency, the database key is `(owner_id, operation_id)`. RelayNote stores only a domain-
separated SHA-256 fingerprint of the normalized operation plus its original terminal outcome,
version, and sequence. It does not store title/content in the operation table. Retrying identical
input returns the original fields with `replayed: true`, even if the note later changes. It never
adds another note mutation, change row, or sequence increment.

Reusing the same operation ID with different normalized input is a protocol error:

```json
{
  "detail": {
    "code": "operation_id_reused",
    "message": "operation_id was previously used with a different request",
    "operation_id": "c6a864fe-4142-42c7-8901-dce7905b05dc"
  }
}
```

This returns HTTP `409`. Processing stops at that operation. Because previous operations have their
own transactions, earlier results in the batch may already be committed. A database/infrastructure
failure also propagates as an error instead of being converted to a business outcome. In either
case, retrying the complete batch is safe: committed operations replay, while an uncommitted
operation can be attempted again.

Every push operation locks the user's row with PostgreSQL `FOR UPDATE` before reading its operation
record or note. This matches the legacy mutation lock order. Concurrent identical submissions
serialize: the first commits the result and the waiter replays it. Concurrent updates from the same
base version serialize so at most one applies and the other records a conflict.

## Retained-history cursor floor

`users.minimum_valid_cursor` records the oldest exclusive pull cursor still accepted. It defaults
to zero, and this phase does not advance it or delete any change records or tombstones. Therefore all
currently issued cursors remain valid.

If future retention advances the floor to `N`, `after_sequence=N` remains valid while any smaller
cursor returns HTTP `410 Gone`:

```json
{
  "detail": {
    "code": "sync_cursor_expired",
    "message": "The synchronization cursor is older than retained history",
    "provided": 12,
    "minimum_valid_cursor": 20,
    "bootstrap_required": true
  }
}
```

The device must obtain a new bootstrap before replacing its incremental cursor. The browser commits
the replacement snapshot and cursor together while preserving local queue entries and conflict
records. If recovery fails, it keeps its last committed workspace and retries recovery later.
A future purge job must
take the same per-user write lock, advance the floor atomically with its retention decision, and
coordinate change-row and tombstone deletion. That policy must be implemented and tested before any
history is actually removed.

Browser scheduling, page commits, hydration, and recovery are documented in the
[frontend synchronization state machines](frontend-architecture.md#pull-state-machine).

## Manual conflict resolution

The browser reviews the original conflict alongside current state from the existing authenticated
note GET. Another read at confirmation protects against a stale comparison. Selecting an
authoritative body or a confirmed absence changes only browser state and retires the covered
unsent drafts. A submission with an unknown outcome has to settle before the decision can commit.

Keeping a copy uses a fresh note UUID and a fresh create operation UUID. Applying local text uses
the original note UUID, a fresh update operation UUID, and the server version accepted at review.
An intervening write can still cause a version rejection, which leaves the conflict open. An
authenticated 404 disables the update action and permits a separate copy.

Each staged mutation uses the normal push protocol. Retrying after a lost response reuses the same
operation ID and payload. The local IndexedDB acknowledgment transaction records the result and
retires the covered conflict evidence together. Neither the review nor the result changes the pull
cursor. No automatic merge or additional server endpoint is involved.
