# RelayNote web application

The React and TypeScript client stores each owner's notes and pending operations in IndexedDB.
Phase 3B-2 adds incremental pull to durable push. A visible online workspace synchronizes on sign-in,
reconnect, local saves, Sync Now, and a 30-second polling interval.

## Start the frontend

Requirements: Node.js 20.19 or newer, npm, and a RelayNote backend at
`http://127.0.0.1:8000`.

```bash
cd frontend
cp .env.example .env.local
npm ci
npm run dev
```

Open <http://127.0.0.1:5173>. The default `VITE_API_BASE_URL` is blank, so browser requests remain
same-origin and Vite forwards `/api` and `/health` to `VITE_DEV_API_TARGET`. This avoids permissive
development CORS middleware. These variables are public build configuration, not secrets; never put
credentials or access tokens in a `VITE_*` variable.

For deployment, serve or reverse-proxy the frontend and API under one origin, or design an explicit
backend origin allowlist. Do not use a wildcard CORS policy for authenticated requests.

## Verification commands

```bash
cd frontend
npm ci
npm run typecheck
npm test
npm run test:coverage
npm run lint
npm run format:check
npm run build
```

The real-browser suite uses pinned Playwright builds and actual browser IndexedDB.
On a supported Linux runner, install the engines once and select one or run all three.

```bash
cd frontend
npm ci
npx playwright install --with-deps chromium firefox webkit
npm run test:e2e -- --project=chromium
npm run test:e2e -- --workers=1
```

On an older platform for which Playwright no longer supplies Chromium, use an installed
Chromium-family browser. On macOS with Google Chrome, for example:

```bash
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
  npm run test:e2e
```

Vitest uses `fake-indexeddb` for deterministic transaction and race tests. It cannot, by itself,
prove persistence in a browser engine; the Playwright suite covers that separate boundary.

### Live PostgreSQL browser tests

From the repository root, start a dedicated database and run the API on port 58000. Keep this
terminal open. Use a fresh Compose project name if this one already exists.

```bash
export POSTGRES_DB=relaynote_e2e POSTGRES_USER=relaynote POSTGRES_PORT=55432
export POSTGRES_PASSWORD="$(.venv/bin/python -c 'import secrets; print(secrets.token_urlsafe(32))')"
export SECRET_KEY="$(.venv/bin/python -c 'import secrets; print(secrets.token_urlsafe(48))')"
export DATABASE_URL="postgresql+psycopg://relaynote:${POSTGRES_PASSWORD}@127.0.0.1:55432/relaynote_e2e"
export ENVIRONMENT=development
docker compose -p relaynote_history_e2e up -d --wait db
.venv/bin/alembic upgrade head
export SYNC_HISTORY_FILE="$(mktemp -d)/history.json"
.venv/bin/python -m app.sync_history_admin initialize
.venv/bin/python -m app.sync_history_admin bind --previous unbound
.venv/bin/python -m app.sync_history_admin activate
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 58000 --no-access-log
```

From a second terminal, run the suite with the installed engines or the installed-Chrome override
shown above.

```bash
cd frontend
VITE_DEV_API_TARGET=http://127.0.0.1:58000 RELAYNOTE_LIVE_E2E=1 npm run test:e2e -- --workers=1
```

The live tests use disposable accounts and real FastAPI/PostgreSQL responses. The other browser
tests use synthetic fixtures or exercise IndexedDB directly. See the
[browser runbook and compatibility results](../docs/browser-testing.md) for engine and OS coverage,
test selection, failure artifacts, clipboard fallback, and offline reload limits.
Afterward, stop Uvicorn and remove only the test project's disposable database.

```bash
docker compose -p relaynote_history_e2e down -v
```

## Durable push lifecycle

Each local mutation writes the user-visible note projection and its queue record in one IndexedDB
transaction. A never-submitted `draft` may coalesce repeated edits while retaining a stable UUID.
Immediately before transmission, the repository atomically marks it `submitted`. Its operation ID,
type, note ID, base version, title, and content are immutable from that point onward.

The push controller:

1. requires the same authenticated, online workspace before and immediately before transmission;
2. drains serialized autosave before every batch;
3. freezes at most 50 ready operations in durable queue order;
4. sends at most one operation from each note's dependency chain;
5. validates the response IDs, order, and outcome-specific fields; and
6. atomically stores terminal outcomes, conflicts, acknowledged versions, and successor rebases.

A change made while an earlier request is in flight becomes a new successor operation. After an
applied predecessor, that draft receives the returned version as its `base_version`; it cannot be
sent early. The earlier result never replaces newer local title or content.

Push results contain metadata, not a note snapshot. `acknowledgedVersion` records the highest
version positively observed or acknowledged. `serverState` holds the current note body and
timestamps obtained through bootstrap or hydration, and deletion clears that projection. The UI can show
`Synchronized` without inventing server content or timestamps.

The response transaction deliberately does not update the incremental pull cursor. A push
`sync_sequence` proves that one mutation was recorded, not that this browser applied all earlier
remote changes.

## Retry, failure, and conflict behavior

The controller exposes `idle`, `syncing`, `offline`, `retrying`, `conflict`, and `error` states.
Network failures, timeouts, `408`, `429`, and `5xx` responses use bounded exponential backoff with
jitter. After the automatic retry limit, the UI offers a manual retry. An ambiguous response keeps
the exact submitted record; reload and retry send the same UUID and payload so backend idempotency
can return the stored result without applying the mutation twice.

If the server applied a mutation but the local IndexedDB result transaction fails, that transaction
rolls back and the operation remains `submitted`. Its next request is the same idempotent retry.

- `applied` records the returned version and sequence, then unblocks a direct successor.
- `conflict` and `not_found` create explicit conflict records and preserve the local payload.
- `409 operation_id_reused` permanently marks only the named operation for attention; other
  submitted operations remain safe to replay.
- A structural `422` marks that rejected batch as a permanent validation failure rather than
  retrying forever.
- `401`/`403` stops synchronization and clears the tab session; durable owner-partitioned data is
  retained but hidden until that account authenticates again.

The controller coalesces triggers in one JavaScript runtime. Where the browser exposes Web Locks,
it also serializes push loops across tabs for the same IndexedDB database and account. Without
that API, separate tabs can submit the same frozen operation. The backend still deduplicates the
mutation. A tab reading another tab's results may need a reload to refresh its view.

## Authentication and isolation

Registration uses the JSON endpoint and then signs in through the form-encoded login endpoint. The
access token is stored only in tab-scoped `sessionStorage`, never `localStorage` or IndexedDB. Every
note, operation, sync state, and conflict is keyed by the authenticated user's UUID. The UUID
decoded from the JWT is only a local partition key; FastAPI remains the authentication authority.

The controller captures both owner and token, rechecks them around asynchronous work, and aborts on
logout or account switch. A late response from the previous session is not applied to the newly
visible partition. Its old submitted operation remains recoverable when its owner signs in again.

Closing the tab removes the session. Token expiry or a protected `401`/`403` requires an online
sign-in before durable notes are shown. There is no service worker, so an offline hard reload also
depends on the browser already having the application assets cached.

## Bootstrap and crash boundary

A new account still needs one online `GET /api/v1/sync/bootstrap`. Notes and
`snapshot_sequence` commit atomically. The client does not construct unsafe offset pages when the
backend returns `413 bootstrap_too_large` above 500 notes or 5 MiB.

Autosave is serialized and a push drains all revisions known to the React process before selecting
operations. Selection, note switching, logout, and document hiding also attempt a flush. Browsers do
not guarantee completion of asynchronous IndexedDB work during abrupt process or operating-system
termination, so RelayNote does not claim to preserve final keystrokes that never reached IndexedDB.
Once a local transaction commits, its operation survives reload and remains safe to retry.

## Incremental pull and recovery

Each round pins the first page's snapshot sequence. The browser hydrates current note state and
commits it with the next cursor and pinned progress in one IndexedDB transaction. Reload or Sync Now
resumes a committed window after an interruption. A deleted note or a stale base preserves any
pending overlay and conflict evidence.

When retained history expires, the browser requests a consistent replacement bootstrap. Failed or
oversized recovery preserves the existing workspace and queue. The header shows the time of the
last completed download or snapshot and surfaces recoverable sync errors.

## Resolve a conflict

Select a note marked **Needs attention** and open **Resolve conflict**. The dialog compares your
saved local text with the current server state. You can close it or press Escape and return
later. **Use server version** asks before discarding the local edit from the active workspace.
**Save local version as a new note** makes a separate copy. **Apply local version to server**
asks for confirmation and uses the reviewed version in a new update. When the original was
deleted, use the separate-copy option to keep the text.

A queued resolution remains recoverable until its server result commits locally. Reopen the
comparison after reload to inspect its status or retry synchronization. The browser requires
an online review to begin a new resolution. Newer edits or another rejected version may still
require a decision after the first attempt.

See [the frontend architecture](../docs/frontend-architecture.md) for transaction, session,
and recovery details.

## Conflict History

Open **Conflict History** from the workspace header to inspect, search, and export open or resolved
evidence. Resolved text can be copied or restored as an independent note, including offline.
Permanent removal requires confirmation and is limited to evidence that the sync queue no longer
needs. History stays in this browser. Downloaded JSON can contain private note text.

See [Conflict history and recovery](../docs/conflict-recovery.md) for the export format and
browser-storage limitations.

## Database restore recovery

If RelayNote reports **Recovery required**, keep the browser workspace intact and download
the recovery bundle before reconciliation. Close older RelayNote tabs when upgrading
IndexedDB. The optional receipt check reads the current timeline without replaying old
operations. [Recovery runbook](../docs/restore-generation.md#browser-evidence-and-manual-recovery)
