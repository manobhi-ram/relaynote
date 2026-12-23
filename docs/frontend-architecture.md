# RelayNote frontend architecture

RelayNote's browser client combines a React interface with an owner-partitioned IndexedDB
workspace. It uploads durable local operations through the idempotent push API and downloads
remote changes through a dedicated pull controller. Both use the existing FastAPI contracts.

A push result acknowledges one mutation. Only a committed pull page or bootstrap snapshot updates
the browser's durable pull position.

## Restore recovery

IndexedDB version 3 retains existing records. Bootstrapped workspaces without a generation
are quarantined for review. Push binds frozen submissions to the workspace's generation.
Pull uses that value for pagination and hydration. Local transactions reject results after a
recovery flag is stored. The old projection, drafts and conflicts remain available across
reload. Receipt verification is explicit and never replays an operation.
[Recovery and compatibility](restore-generation.md#browser-evidence-and-manual-recovery)

## Modules and responsibilities

```text
React presentation components
  <- workspace projection and controller state in App
       -> serialized autosave barrier
       -> PushSyncController
            -> typed API client -> POST /api/v1/sync/push
            -> IndexedDB repository
                 -> notes + operations + conflicts (one result transaction)
       -> PullSyncController
            -> change metadata and current note GET
            -> notes + operations + conflicts + syncStates (one page transaction)

authentication provider
  -> tab-scoped sessionStorage token
  -> authenticated bootstrap and push calls
```

- `src/components` contains callback-only presentation components and status labels.
- `src/App.tsx` owns the currently visible user projection and wires lifecycle events to the
  controller; it does not implement the push protocol itself.
- `src/sync` owns push and pull state machines, workspace locking, and session revalidation.
- `src/api` implements the exact backend encoding and validates untrusted response structure,
  operation order, UUIDs, and outcome-specific nullability.
- `src/storage` owns IndexedDB schema and all atomic queue/result transitions.
- `src/hooks` owns online status and serialized, drainable autosave.
- `src/auth` owns the tab session and decoded local partition identity.
- `src/domain` defines last-known server state, local overlays, queue records, conflicts, and sync
  cursor metadata.

No global state framework is required. IndexedDB is the durable source, the controller owns protocol
state, and React owns the active view.

## IndexedDB schema and three kinds of state

Database version 3 uses the existing five stores:

| Store        | Key                     | Purpose                                                         |
| ------------ | ----------------------- | --------------------------------------------------------------- |
| `workspaces` | `userId`                | Authenticated local identity metadata and last-open time        |
| `notes`      | `[userId, noteId]`      | Last full server snapshot, acknowledged version, local overlay  |
| `operations` | `[userId, operationId]` | Durable draft, immutable submission, and terminal result        |
| `syncStates` | `userId`                | Bootstrap status, durable cursor, pinned window, last pull time |
| `conflicts`  | `[userId, conflictId]`  | Explicit unresolved or resolved local conflicts                 |

Version 2 adds `acknowledgedVersion` to note records. The upgrade derives it from the prior full
`serverState.version` when available; local-only records remain null. Every store query is scoped by
the authenticated user UUID.

A note keeps three deliberately separate facts:

1. `serverState` is the last full current note returned by bootstrap or hydration. `serverAbsent`
   records a confirmed deletion. A missing hydration result can establish absence without
   establishing its exact version.
2. `acknowledgedVersion` is the highest positively observed version from bootstrap, hydration,
   tombstone metadata, or an applied push result.
3. `localState` is the currently visible title, content, deletion intent, and local edit time.

Pending operations are the durable bridge between local intent and server acknowledgement. A push
result contains version and sequence metadata but no note body; keeping these fields separate avoids
false historical or authoritative-content claims.

## Operation lifecycle

```text
local transaction          selection transaction           result transaction

draft ───────────────────> submitted ─────────────────────> applied
  │                              │                          conflict
  │ coalesce while unsent        │ immutable retry          not_found
  │                              │                          failed
  └─ cancelled by newer intent   └─ survives reload
```

Creating a note atomically writes its local record and a client-UUID `create`. Updating atomically
writes the local projection and an `update` based on the acknowledged version. Deleting atomically
marks the note locally deleted and queues a versioned `delete`. A never-submitted local create may
be removed without a meaningless server tombstone.

Repeated edits can coalesce into the same `draft`, retaining its stable operation UUID and original
base version. `preparePushBatch` opens a read/write operation-store transaction, orders ready work by
creation time and UUID, and marks at most 50 records `submitted`. From then on, operation ID, type,
note ID, base version, title, and content are immutable.

Only the earliest ready operation for a note can enter a batch. If the user edits while an operation
is submitted, the new draft records `dependsOnOperationId` and has no usable base version. An
applied predecessor atomically supplies its returned version and clears that dependency. Conflict,
not-found, and permanent failures leave successors blocked for future manual resolution. This
prevents a dependent update from racing its prerequisite.

## Push controller state machine

The framework-independent `PushSyncController` publishes:

| Phase      | Meaning                                                                      |
| ---------- | ---------------------------------------------------------------------------- |
| `idle`     | No ready work remains for this workspace                                     |
| `syncing`  | A frozen batch is being sent or locally committed                            |
| `offline`  | Network availability is false; durable work remains queued                   |
| `retrying` | A transient or ambiguous failure is inside bounded backoff                   |
| `conflict` | One or more explicit conflict records require later user resolution          |
| `error`    | Authentication, local storage, validation, or retry-limit failure stopped it |

For one run, the controller:

1. captures the authenticated user and token and requires online availability;
2. drains autosave before every batch, not just before the first page of queued work;
3. revalidates the same user and token after asynchronous boundaries;
4. atomically freezes up to 50 ready operations;
5. revalidates again immediately before sending the exact request;
6. validates and atomically applies the response; and
7. repeats so newly unblocked successors use their predecessor's returned version.

One in-memory flight is allowed per IndexedDB database and user. Concurrent calls share it instead
of creating overlapping loops. `stop()` invalidates the generation and aborts the active request on
logout, account switch, or teardown. Web Locks serialize sync loops across same-origin tabs for
the same database and owner where supported. Without Web Locks, the in-memory guard applies only
within one tab and backend idempotency protects a concurrent replay. Tabs refresh their own
views after local writes and push results. They do not subscribe to changes from other tabs.

## Response validation and atomic result processing

The API client accepts only an exact result for every submitted operation in the same order:

- `applied`: positive `note_version`, positive `sync_sequence`, and `replayed`;
- `conflict`: positive current `note_version`, null sequence, and `replayed`; or
- `not_found`: null version, null sequence, and `replayed`.

The repository re-verifies each matching owner-scoped record is still the same immutable submitted
payload. It then uses one IndexedDB transaction over `notes`, `operations`, and `conflicts` for the
whole HTTP response.

Applied results update `acknowledgedVersion`, retain the last full `serverState`, store the terminal
metadata, and rebase direct successors. They do not replace newer local title/content. Conflict and
not-found results store the frozen local payload in an explicit conflict record. A conflicted delete
remains visible for recovery even though its local deletion intent is retained.

The transaction never modifies `syncStates.cursor`. The returned push sequence belongs to the
terminal operation record only. Advancing the pull cursor here would skip remote events that this
browser has not applied.

If IndexedDB aborts after the server committed, every local change in the result transaction rolls
back and the queue record remains `submitted`. Retrying the same operation lets backend
idempotency return the original outcome and gives the browser another chance to commit it.

## Retry and permanent failures

Submitted operations survive page reload with their exact request fields. Timeouts, connection
loss, `408`, `429`, and `5xx` responses use bounded exponential backoff with equal jitter. The
default request timeout is 15 seconds; automatic retry uses at most three backoff steps beginning at
500 ms and capped at 8 seconds. After that, the operation remains durable and the UI offers manual
retry.

Outcomes that must not loop indefinitely are handled separately:

- A protected `401`/`403` invalidates the session and stops the loop without deleting queued work.
- `409 operation_id_reused` permanently records a conflict for only the named submitted operation.
  Other submitted operations may be replayed because earlier members of a backend batch can already
  have committed.
- A structural `422` marks the submitted batch as a validation failure. Correct frontend encoding
  should make this exceptional.
- A malformed or mismatched response is rejected. Submitted records are retained because the
  backend outcome may be ambiguous.
- Local integrity or storage failures surface as errors; they are never translated into successful
  synchronization.

Conflict and failure records contain local mutation data for recovery. The UI signals them but does
not silently overwrite, merge, or discard that payload. The manual workflow below lets the user
choose a resolution.

## Autosave durability boundary

Autosave serializes IndexedDB writes so a slow earlier save cannot replace a newer revision. Its
`flush()` call is single-flight and drains again when a new edit is scheduled during an in-progress
write. The controller awaits that complete drain immediately before selecting every batch, so it
cannot knowingly transmit an older durable draft while a newer editor revision is pending.

Edits made after an operation is frozen are intentionally successor operations. A local write
failure leaves the UI in an unsaved/error state and blocks push selection; it is never presented as
synchronized.

Page visibility changes, note selection, and logout attempt a flush, but browser termination cannot
guarantee completion of asynchronous IndexedDB work. RelayNote therefore does not promise recovery
of final keystrokes that never committed locally. Already committed notes and queue records survive
reload.

## Authentication and user isolation

The bearer session lives in tab-scoped `sessionStorage`, never IndexedDB or `localStorage`. The
decoded JWT subject selects a local partition only; it is not treated as proof of authentication.
FastAPI validates every protected request.

Before sending or applying a response, the controller requires the captured user ID and token still
match the active session. An account switch cannot cause user A's operation to be sent with user B's
token or applied to B's partition. A response that arrives after the switch is ignored locally;
user A's submitted record remains available for an idempotent retry when A authenticates again.

On logout or expiry, React immediately hides the old projection. Durable local data is neither
deleted nor exposed to the next account. The controller and application never log tokens or note
content.

## Consistent bootstrap and expired-history recovery

An uninitialized workspace must be online. `GET /api/v1/sync/bootstrap` returns all active notes and
one snapshot sequence from a consistent backend state. The repository validates it and atomically
updates notes plus the cursor while protecting local pending overlays and unresolved conflicts.

The browser does not combine independently timed offset pages. Above 500 notes or a 5 MiB body, the
backend returns `413 bootstrap_too_large`; a new local workspace remains blocked until a future
server-managed snapshot-pagination design exists. An initialized workspace keeps its previous notes,
operations, conflicts, cursor, and window if rebootstrap fails or exceeds that same limit.

## Pull state machine

1. Read the authenticated owner's durable cursor and any saved window. Request up to 50 changes
   after that cursor, passing the existing `snapshot_sequence` when resuming.
2. Validate contiguous sequences, the page length, its next cursor, the pinned bound, and the
   paging flag. An empty final page keeps the cursor at its existing position.
3. Coalesce events to the last event per note in that page. Hydrate create/update metadata with
   at most four concurrent authenticated note GETs. A hydrated body may be newer than its event.
   An authenticated note-not-found response establishes current absence. A deletion event avoids
   hydration, and any other failed request leaves the page unapplied.
4. Drain the editor's pending local save before changing notes. Apply the staged projections,
   preserve pending overlays and immutable submissions, record conflict evidence, and persist the
   cursor and window in one IndexedDB transaction. The transaction checks that its starting cursor
   and pinned bound still match the stored state.
5. A final commit clears the pin and records the completion time. Later writes belong to a new
   round. A failure or reload resumes from the last committed cursor and bound. A round yields
   after eight pages, with the window still pinned for the next trigger.
6. If the backend explicitly returns `410 sync_cursor_expired`, obtain a consistent bootstrap
   snapshot. Replace the authoritative projection and cursor together, preserving older conflict
   evidence, operation IDs, and local overlays. A failed recovery leaves the old cursor usable
   for another recovery attempt.

Remote changes preserve locally edited text. A draft based on a stale version can record a conflict
immediately. A submitted operation may have produced the observed event, so its exact replay
establishes which operation succeeded and which successor still conflicts. The editor records the
version it displayed so an edit awaiting autosave cannot adopt an unseen remote version.

Push and pull share an owner-scoped workspace lock. Push runs first on login, reconnect, local
saves, and Sync Now. Pull follows and also runs through the same trigger every 30 seconds in a
visible online workspace. Session changes cancel requests, and every apply checks the captured
owner and token. With Web Locks, tabs on the same origin coordinate through that lock. Without
Web Locks, same-tab serialization, cursor checks, backend version checks, and idempotent replay
provide the fallback protections.

Separate browser contexts converge on acknowledged server changes as their pull rounds complete.
They may temporarily see a newer current state than their recorded event cursor. Local conflicts
remain visible until explicit resolution. Foreground polling and per-note hydration keep deployment
simple, with the known request cost documented in the performance baseline.

## Manual conflict resolution

`ConflictDialog` uses a native modal with named comparison regions, keyboard controls, and
readable local and server text on both desktop and mobile. Opening it drains local autosave and
reads the owner’s saved conflict and local overlay. A protected note GET refreshes the server
column. Cached server data is labeled when the refresh fails. Closing the dialog leaves all data
intact.

`ConflictResolutionController` shares the owner’s synchronization lock with push and pull. It
refreshes the remote note again at confirmation and returns an updated comparison if that version
changed. The repository checks the exact reviewed local overlay and the current attempt inside a
transaction. A second tab cannot stage the same decision, even if cross-tab Web Locks are
unavailable. Actions wait for any ambiguous submitted operation on the original to settle.

| Decision            | Local commit                                                                                                        | Completion                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Use server version  | Adopt the refreshed body or confirmed absence, retire covered drafts that were never sent, and archive the evidence | The local transaction commits                          |
| Save as a new note  | Stage one new note UUID, one create operation UUID, and their conflict linkage                                      | The browser commits the create acknowledgment          |
| Apply local version | Stage a fresh update UUID with the reviewed server version as its base                                              | The browser commits the version-checked acknowledgment |

An open record begins unresolved. Staging a server-writing choice sets it to resolving. Ambiguous
network failures, reloads, and failed local result commits keep that same operation recoverable.
A terminal rejection moves the attempt to failed and leaves the original conflict open. A
version rejection refreshes the server column for another explicit decision. The acknowledgment
transaction resolves only the evidence covered by the selected action. A successful copy can
finish while newer edits on the original still need a decision.

Pull can continue preserving local overlays while a resolution waits. A later hydration wins over
an earlier replay for the authoritative projection. Later text on a pending update is queued as
a separate dependent operation. Neither a resolution review nor a push acknowledgment advances
the pull cursor.

An authenticated note 404 allows keeping the server’s absence or copying the local text. The
apply action requires a live note. A conflicting delete represents a distinct prior intent.
Choosing apply uploads the displayed title and text. The application never merges note content.
Archived evidence lives in the owner’s existing IndexedDB partition. The workflow requires an
online comparison. The [browser runbook](browser-testing.md) lists engine coverage for the
two-context convergence and manual-resolution tests.

With Web Locks available, tabs sharing an origin and database serialize synchronization per
workspace. Otherwise the in-memory lock orders work within each tab. IndexedDB transactions
still protect queue transitions, resolution reservations and cursor commits across tabs. Two
tabs can transmit the same frozen request. If a tab has already committed the exact terminal
verdict for that payload, the second tab accepts it without writing the note or conflict
again. The replay flag can differ. A different verdict or changed frozen payload still raises
an integrity error. Server idempotency applies to one owner and operation ID. Separate
operation IDs represent separate intents, subject to version checks.

## Conflict history, recovery, and removal

`ConflictHistory` reads an owner-scoped IndexedDB snapshot of evidence, original note projections,
and operation references. It keeps the archived remote comparison, the snapshot reviewed during
resolution, and the latest cached server state separate. Existing records without a captured
comparison stay readable with missing fields labeled as unavailable. The app rechecks the active
session before displaying history or requesting a download.

The same `conflicts` store tracks an optional restoration link for each saved text source. A single
read/write transaction checks that evidence is resolved and either reopens a prior recovery or
writes the independent note, its regular create operation, and the link. IndexedDB serializes
concurrent attempts across tabs. The push controller treats the recovery like any other local
create. No history field is sent to the backend.

Removal reads and validates the explicitly selected owner-scoped records and their dependencies
inside one write transaction. Open evidence and evidence referenced by live operations block
removal. The transaction may retire an exclusively linked rejected operation’s unused body while
keeping its terminal receipt. The receipt marks intentional removal so older rejected operations
cannot resume blocking future edits.

Local history does not share the note sync cursor and survives a normal browser reload. Its
availability depends on that browser retaining IndexedDB. See
[Conflict history and recovery](conflict-recovery.md) for the export schema and lifecycle.
