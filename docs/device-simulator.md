# Multi-device synchronization simulator

RelayNote Phase 2C-1 includes a lightweight Python device simulator used by the integration suite.
It is a deterministic test client, not a production SDK or user interface. Each logical device has
independent state and bearer credentials over the suite's shared in-process HTTP transport. It uses
only the public bootstrap, pull, note-read, and push APIs for synchronization.

## Simulated persisted device state

The simulator's storage keeps these values together:

- `server_notes`, the authoritative current note states most recently hydrated from the server;
- `notes`, the user-visible local map with pending edits or conflict payloads overlaid;
- the last fully applied exclusive pull cursor;
- an optional active `snapshot_sequence` while a bounded pull round is being paginated;
- pending offline operations, including their stable client-generated note and operation UUIDs;
- explicit conflict records containing the original local operation and the observed server result;
- operation UUIDs already used by that device, preventing accidental local key reuse.

Pending edits are overlays rather than replacements for authoritative hydrated state. A remote pull
may update the server-facing version of a note, but it never rewrites or silently rebases the
pending operation's payload, base version, or operation ID. A conflict therefore retains the user's
local draft for manual resolution.

The in-memory storage adapter exposes an atomic commit boundary so tests can inject a failure. The
simulator stages note changes, the next cursor, and the active snapshot bound before replacing its
committed state. The same adapter can be passed to a reconstructed device object, so a simulated
crash before replacement leaves all three values at their prior state. This models local transaction
semantics; it is not disk persistence and does not claim survival across a real process or OS crash.

## Initial bootstrap

`GET /api/v1/sync/bootstrap` returns all active notes and the sequence corresponding to that
snapshot. The simulator builds a complete staged note map and commits it with
`snapshot_sequence`. Pending operations and prior conflict records remain intact.

Bootstrap is all-or-error. The current server rejects snapshots containing more than 500 notes or
serializing above 5 MiB with `413 bootstrap_too_large`; it does not expose a paginated snapshot
token. If bootstrap is required but unavailable, the simulator raises an explicit condition and
does not replace notes, advance the cursor, or discard pending edits. A larger-account bootstrap
protocol remains future work.

## Incremental reconciliation

The first `GET /api/v1/sync/changes` request starts at the locally committed cursor and captures the
returned `snapshot_sequence`. When `has_more` is true, the simulator commits that bound with the
first successfully applied page and sends it on every later page. Concurrent writes above the bound
are therefore deferred to the next pull round. The bound is cleared atomically with the final page.

For each page, the simulator:

1. stages a copy of the local authoritative note map;
2. coalesces repeated metadata events for a note to the last event in that page;
3. applies a `deleted` event by removing that note from `server_notes` and, unless protected by a
   pending/conflicting local edit, from the user-visible `notes` map;
4. hydrates `created` and `updated` events with `GET /api/v1/notes/{note_id}`;
5. atomically commits the staged notes, `next_sequence`, and active snapshot-bound state.

The change log is metadata-only. A hydrated GET response is current note state and may be newer
than the metadata event; it is never described or stored as that event's historical body. A current
version equal to or greater than the event version is safe to retain while the cursor advances only
to the page's `next_sequence`. The later event for any newer version still arrives in a subsequent
pull.

A note may be deleted after its metadata was read but before hydration. In that case note GET
returns `404`, the simulator records authoritative current absence while retaining any protected
local overlay, and the later deletion event remains eligible for a future pull. A returned version
below the event version, a transport error, inconsistent sequence/cursor metadata, or a local commit
failure aborts the page without advancing the cursor.

The simulator never advances its pull cursor from a push result's `sync_sequence`: unseen earlier
events could exist. It also never advances merely to `snapshot_sequence`; only a locally committed
page's `next_sequence` becomes durable.

## Offline push and idempotent retry

Offline create, update, and delete operations are committed to simulated local storage before
network I/O. Creates use a stable client note UUID, and every operation retains one UUID across
retries. Push batches use `POST /api/v1/sync/push`, map returned results by operation ID, and drain
larger local queues in server-bounded groups of at most 50.

- `applied` removes the pending operation after the result is committed locally. Create/update
  state is hydrated as current state; delete removes the local authoritative note.
- `conflict` and `not_found` move the pending operation into an explicit conflict record containing
  the unchanged local payload. The simulator preserves the material needed for a future manual
  resolution workflow, but does not implement that workflow.
- A deliberately lost response leaves the pending queue unchanged. Retrying the identical request
  returns the backend's durable original result with `replayed: true` and cannot duplicate a note
  mutation or synchronization sequence.
- A transport or infrastructure error is not converted to success. Because backend operations have
  partial-success transaction semantics, retrying the same stable IDs safely discovers any earlier
  committed results.

Pulling a remote update never discards a queued local overlay. If the queued operation's base
version is now stale, push records a recoverable conflict rather than merging or overwriting either
side.

## Expired history and rebootstrap

`410 sync_cursor_expired` means incremental history can no longer satisfy the device cursor. The
simulator stages a new bootstrap, replaces authoritative notes, sets the bootstrap sequence as the
cursor, and clears any active pull bound in one local commit. Pending operations and conflict
records are preserved unchanged, so stale offline edits later produce normal explicit push
conflicts.

If that bootstrap returns `413`, the simulator raises `BootstrapUnavailable`; other protocol/HTTP
failures raise `DeviceProtocolError`, and an injected local commit failure raises `LocalCommitError`.
Existing state, the expired cursor, pending operations, and conflict records remain untouched in all
of these cases; the client does not pretend synchronization succeeded.

## Correctness invariants

- An acknowledged applied edit is not silently lost; a later remote mutation can supersede it only
  through another versioned server operation.
- Retried operation IDs cannot apply a mutation or sequence twice.
- Hydrated bodies are labeled current state, never historical event payloads.
- No pull cursor advances unless its corresponding local note changes commit atomically.
- Local edit payloads survive remote hydration, simulated crashes, and rebootstrap. A terminal
  conflict or not-found result moves the payload from the pending queue into a conflict record.
- Every request uses one device's bearer token; bootstrap, pull, hydration, and push remain
  owner-scoped.
- Conflicts are explicit records with the original local payload available for manual resolution.

## Boundaries

The simulator demonstrates protocol behavior against PostgreSQL but is not durable client product
code, a frontend, or evidence of production readiness. Its storage is in-memory, its calls are
serialized, and it permits only one pending operation per note. Current-state hydration is an N+1
request pattern because no batch hydration endpoint exists. It does not implement manual conflict
resolution, merge conflicts automatically, implement a server retention job, solve bootstrap for
accounts above the current limits, or provide end-to-end encryption.

The expired-history tests advance `minimum_valid_cursor` directly because no retention job exists,
and the unavailable-bootstrap test injects a lower size limit. Device synchronization itself still
uses the public HTTP endpoints. These controlled test seams make otherwise future operational states
deterministic; they are not production retention or network-fault implementations.
