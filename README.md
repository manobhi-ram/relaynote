# RelayNote

RelayNote is a privacy-focused, multi-user notes API built as an interview-ready backend
portfolio project. The repository contains Phase 1 authentication and isolated note CRUD plus the
Phase 2A change log/tombstone foundations, Phase 2B bootstrap/pull/push APIs, and a Phase 2C-1
multi-device synchronization simulator with end-to-end protocol tests. Phase 2C-2 adds a
reproducible real-HTTP/PostgreSQL performance harness with correctness checks attached to every
workload. Phase 3A adds a usable React and TypeScript client with owner-partitioned IndexedDB,
durable offline edits, and an initial consistent bootstrap. Phase 3B-1 adds reliable browser push
synchronization with immutable retries, explicit conflicts, and atomic IndexedDB result handling.
Phase 3B-2 adds paginated incremental pull, current-state hydration, and browser convergence.
Phase 3B-3 adds an explicit browser conflict workflow with durable resolution attempts.
Phase 3C-1 adds browser-local conflict history, offline recovery as a new note, JSON export, and
guarded removal of archived evidence.

Privacy-focused does not mean end-to-end encrypted. The server and database can read active note
content. TLS must be terminated by the production deployment. RelayNote does not automatically
merge conflicts. The Python device simulator remains test infrastructure rather than a production
client.

## Architecture

The project keeps one deliberately small backend service and one browser application:

```text
HTTP request
  -> FastAPI router (transport, status codes, authentication dependency)
  -> service (business rule and transaction)
  -> SQLAlchemy model/session
  -> PostgreSQL

React component
  -> workspace/auth controller
  -> push synchronization controller
       -> typed IndexedDB repository and durable operation queue
       -> authenticated FastAPI client
```

- `app/api`: versioned HTTP routes and request dependencies.
- `app/services`: authentication, ownership-scoped CRUD, version checks, transactional change
  tracking, consistent snapshots, and idempotent batched push.
- `app/schemas`: Pydantic input validation and public response shapes.
- `app/models`: SQLAlchemy 2.x mappings using UUID identifiers and UTC-aware timestamps.
- `app/core`: environment configuration, Argon2 password hashing, and signed access tokens.
- `alembic`: the canonical database schema history. The app never calls `create_all` at startup.
- `tests`: API, authorization, database-constraint, and migration coverage.
- `benchmarks`: deterministic bootstrap, pull, push, concurrency, and failure workloads that use
  the public API and emit JSON plus Markdown reports.
- `frontend`: Vite, React, strict TypeScript, typed IndexedDB persistence, and browser tests.

Every note lookup includes both `note_id` and the authenticated `owner_id`. A caller receives the
same `404` for an absent note and another user's note, which avoids exposing resource existence.
Updates use atomic optimistic concurrency: clients send the version they read; the database update
matches that version and increments it. A stale update receives `409 Conflict` and the current
version.

## Phase 2A change tracking

Every committed note create, update, or delete appends a metadata-only `note_changes` row. Its
composite key, `(owner_id, sequence)`, is the future incremental-sync cursor. Each user has an
independent `users.sync_sequence` counter.

For every mutation, RelayNote:

1. Locks that user's row with PostgreSQL `SELECT ... FOR UPDATE`.
2. Advances the counter inside the current transaction.
3. Mutates the note and inserts its change record.
4. Commits once.

PostgreSQL holds the user-row lock until commit or rollback. A second mutation for the same user
cannot allocate its sequence until the first transaction has finished, so sequence order follows
commit order. A rollback removes the note mutation, counter increment, and change record together;
it does not leave a cursor gap. Different users do not share a lock. `changed_at` is informational;
`sequence` is the authoritative order.

DELETE now creates a versioned tombstone by setting `deleted_at`, incrementing `version`, and
clearing plaintext title/content. Active GET, list, PATCH, and repeated DELETE operations treat the
tombstone as absent. Tombstones and change rows are not purged in Phase 2A. Account deletion remains
the explicit exception and cascades all of that user's data.

The migration does not invent historical events for existing notes. Existing data is preserved
with a zero cursor, and the bootstrap endpoint includes those notes before a device begins
incremental pulls. See [Change tracking design](docs/change-tracking.md) for the mutation invariants.

## Phase 2B-1 bootstrap and pull

`GET /api/v1/sync/bootstrap` returns every active note plus the sequence from the same lock-gated
database state. It takes `FOR SHARE` on the user row; Phase 2A writers need `FOR UPDATE` on that row,
so no same-user mutation can split the note snapshot from its cursor. Bootstrap is intentionally not
paginated across separate transactions. It returns `413` above 500 notes or a 5 MiB serialized JSON
body until a server-managed snapshot pagination protocol exists.

`GET /api/v1/sync/changes` returns immutable change metadata only. It never labels the current note
body as historical event content. Created/updated note state can be read from the existing note GET,
which returns current state and may be newer than the event. Deleted events are tombstone
instructions and the normal note GET returns `404`.

The first pull page captures `snapshot_sequence`. Clients send that same value on later pages, so
all pages read `(after_sequence, snapshot_sequence]`; concurrent writes above the bound remain for
the next pull round. See [Synchronization protocol](docs/synchronization.md) for the complete cursor,
pagination, bootstrap-limit, and tombstone contracts.

## Phase 2B-2 batched push

`POST /api/v1/sync/push` accepts 1–50 strictly validated create, update, or delete operations. A
create uses a client-generated note UUID so an offline device can establish stable references.
Updates and deletes require the note version the client read. A stale version returns a `conflict`
result; it is never overwritten or merged automatically. Missing, deleted, and other-user notes are
reported as `not_found` without exposing their data.

Each operation has a client-generated `operation_id` and its own transaction. RelayNote processes a
batch in submission order, so a conflict does not prevent later independent operations from being
attempted. Successful mutations atomically update the note, advance the user's sequence, append the
change row, and store the operation result. Conflict and not-found results are also stored, but do
not consume a sequence.

The `(owner_id, operation_id)` operation record contains a SHA-256 fingerprint of normalized input
and the original terminal outcome; it never stores note title/content. An identical retry returns
that outcome with `replayed: true` and cannot duplicate a mutation. Reusing the ID with a different
payload returns `409 operation_id_reused`. Earlier operations may already be committed when a later
protocol or infrastructure error stops a batch, so clients can safely retry the whole batch.

An existing note ID owned by the caller—including a tombstone—is a create `conflict` and is never
resurrected. A create collision with another user's globally unique ID is reported as `not_found`.
The full request, response, collision, and retry contracts are in
[Synchronization protocol](docs/synchronization.md).

Each user also has a `minimum_valid_cursor`, currently zero. Pulling from an older cursor returns a
machine-readable `410 sync_cursor_expired` requiring bootstrap. RelayNote does not advance this
floor or purge change rows/tombstones yet; that remains a future, separately tested retention job.

## Phase 2C-1 multi-device simulator

The integration suite includes independent logical Python devices with their own in-memory state,
locally committed pull cursor, active pagination bound, pending offline operation queue, and explicit
conflict records. They use separate bearer credentials over a shared in-process test transport and
synchronize only through the public HTTP APIs. Stable note and operation UUIDs model offline
creation and idempotent retry after a lost response.

Pull reconciliation stages each page before atomically committing both local note changes and the
page's `next_sequence`. The first page's `snapshot_sequence` is persisted across bounded pagination,
so concurrent writes above that bound remain for the next round. An injected local commit failure
leaves the cursor unchanged; reconstructing a device with the same in-memory storage safely replays
the page. This models atomic local transactions, not real disk or process-crash durability.

Change events remain metadata-only. Created and updated notes are hydrated through note GET, whose
body is explicitly current state and may be newer than the event. A concurrent deletion can make
hydration return `404`; the simulator treats that as current absence without inventing a historical
deletion payload. Pending local overlays are preserved during remote hydration and become explicit,
recoverable conflict records when their base versions are stale.

An expired cursor triggers a staged full bootstrap while retaining pending operations. Bootstrap is
currently limited to 500 notes and 5 MiB. If required rebootstrap returns `413` or fails locally,
the simulator leaves notes, cursor, pending edits, and conflicts unchanged and reports that recovery
is unavailable. See [Device simulator design](docs/device-simulator.md) for the reconciliation
algorithm and correctness invariants.

## Phase 2C-2 performance benchmarks

The benchmark harness provisions an isolated PostgreSQL 16 database, one Uvicorn API worker, and a
Python runner in a dedicated Compose project. The runner creates isolated users through the auth
API and measures the existing bootstrap, pull, note hydration, and push contracts over HTTP.
`pg_stat_statements` provides database-side statement counts and aggregate execution time; raw SQL,
credentials, operation payloads, note IDs, and note content are not written to reports.

Smoke mode covers bootstrap sizes and rejection boundaries, pull pagination and N+1 hydration,
push batches and terminal outcomes, 1/2/4/8-device contention, idempotent response-loss recovery,
and local pull-commit failure. Fixed seeds, separate setup/warm-up/measurement phases, monotonic
timing, bounded requests, and always-on correctness assertions make runs repeatable. Performance
budgets are opt-in because local and shared-CI latency is not stable enough for a universal gate.
See [Benchmark design and commands](docs/benchmarking.md) for the full protocol and measurement
limitations, and [the measured performance baseline](docs/performance-baseline.md) for the verified
0.6.0 results and their statistical caveats.

## Browser application and synchronization

The application in `frontend` provides registration, login, search, note selection, create, edit,
delete, empty/error/loading states, local save indicators, keyboard creation, and responsive
offline/online UI. It calls the existing authentication routes and uses
`GET /api/v1/sync/bootstrap` to initialize a new browser workspace.

IndexedDB partitions every note, pending operation, and conflict by the authenticated user UUID.
Each note preserves the last authoritative server state separately from the user-visible local
state. Local create, edit, and delete operations commit atomically with their queue record, so an
edit is never presented as acknowledged merely because it is durable on one device. Draft payloads
may coalesce under one stable operation UUID before transmission. Phase 3B-1 atomically freezes at
most 50 ready operations before each push. Submitted UUIDs and payloads are immutable, so a timeout,
lost response, or reload retries the exact operation through backend idempotency.

The controller runs outside presentation components and exposes idle, syncing, offline, retrying,
conflict, and error states. It drains local autosave before every batch, preserves edits made while
a predecessor is in flight, and uses returned versions to unblock dependent operations. Response
IDs and outcome fields are validated, then terminal results, acknowledged versions, successor
rebases, and conflicts commit in one IndexedDB transaction. A local transaction failure leaves the
operation submitted for safe replay.

Push results contain version and sequence metadata. The last full `serverState` comes from
bootstrap or hydration, and deletion clears that projection. Conflicts and not-found outcomes preserve
the local payload; RelayNote does not merge automatically. Push sequences are stored with operation
results and never advance the pull cursor.

Bootstrap validates the complete response, then stores notes and `snapshot_sequence` in one local
transaction while preserving pending overlays and conflicts. It does not attempt unsafe client-side
pagination. The backend's 500-note and 5-MiB limits produce an explicit `413` state without changing
existing local data.

Bearer tokens live only in tab-scoped `sessionStorage`, never `localStorage` or IndexedDB. A
same-tab reload can restore an unexpired session; tab closure, expiry, or `401`/`403` requires an
online login before the partition is shown again. The push controller rechecks owner and token
around asynchronous work and stops on logout or account switch. IndexedDB survives reload, but the
frontend does not include a service worker, so a hard offline reload still depends on
browser-cached application assets. The decoded JWT subject chooses a local partition only—the
backend remains the authentication authority.

Phase 3B-2 downloads changes on a pinned snapshot window and applies each page with its cursor.
The browser fetches current note bodies, applies tombstones, and keeps pending local edits and
conflicts intact. Sign-in, reconnect, successful push, Sync Now, and foreground polling trigger
synchronization. See
[Frontend architecture](docs/frontend-architecture.md), the [frontend runbook](frontend/README.md),
and the [verified browser screenshot](docs/screenshots/phase3a-notes.png).

## API

| Method   | Path                      | Purpose                                                 |
| -------- | ------------------------- | ------------------------------------------------------- |
| `POST`   | `/api/v1/auth/register`   | Register an account                                     |
| `POST`   | `/api/v1/auth/login`      | Exchange email/password form fields for a bearer token  |
| `POST`   | `/api/v1/notes`           | Create a note                                           |
| `GET`    | `/api/v1/notes`           | List the current user's notes                           |
| `GET`    | `/api/v1/notes/{note_id}` | Get one owned note                                      |
| `PATCH`  | `/api/v1/notes/{note_id}` | Update using the expected `version`                     |
| `DELETE` | `/api/v1/notes/{note_id}` | Create a versioned deletion tombstone                   |
| `GET`    | `/api/v1/sync/bootstrap`  | Return one consistent active-note snapshot and cursor   |
| `GET`    | `/api/v1/sync/changes`    | Pull a bounded page of ordered change metadata          |
| `POST`   | `/api/v1/sync/push`       | Apply 1–50 ordered, version-aware idempotent operations |
| `GET`    | `/health`                 | Process liveness check                                  |
| `GET`    | `/ready`                  | PostgreSQL readiness check                              |

FastAPI's interactive OpenAPI UI is at <http://localhost:8000/docs>, ReDoc is at
<http://localhost:8000/redoc>, and the raw schema is at
<http://localhost:8000/openapi.json>. The OAuth2 form login makes the **Authorize** button in the
interactive docs usable with an email in the username field.

## Run everything with Docker Compose

Requirements: Docker with the Compose plugin.

```bash
cp .env.example .env
python3 -c 'import secrets; print(secrets.token_urlsafe(48))'
```

Run the generator twice: use one value for `SECRET_KEY` and one for `POSTGRES_PASSWORD`. Edit
`.env`, replace both placeholders, and put that same database password in the host-side
`DATABASE_URL`. A URL-safe database password is required because Compose constructs the container
URL from it. For the first startup, initialize the external history before starting the API:

```bash
mkdir -p .relaynote-sync-history
docker compose up -d --wait db
docker compose build api
docker compose run --rm api alembic upgrade head

local_history() {
  docker compose run --rm --user "$(id -u):$(id -g)" \
    -v "$PWD/.relaynote-sync-history:/history-admin" \
    -e SYNC_HISTORY_FILE=/history-admin/history.json \
    api python -m app.sync_history_admin "$@"
}
local_history initialize
local_history bind --previous unbound
local_history activate
docker compose up --build
```

Keep the external ledger when restarting the same database. See the
[restore and upgrade runbook](docs/restore-generation.md) before switching to another
database history.

Compose waits for PostgreSQL, applies `alembic upgrade head`, and starts the API on port 8000.
Stop it with:

```bash
docker compose down
```

Add `-v` only when you intentionally want to delete the local PostgreSQL volume.

## Run locally

Python 3.9 or newer and PostgreSQL are required. Start only PostgreSQL with Compose if desired:

```bash
cp .env.example .env
# Edit all placeholder secrets in .env first.
docker compose up -d db
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -e '.[dev]'
alembic upgrade head
mkdir -p .relaynote-sync-history
export SYNC_HISTORY_FILE="$PWD/.relaynote-sync-history/history.json"
# Only for the initial ledger and unbound database.
python -m app.sync_history_admin initialize
python -m app.sync_history_admin bind --previous unbound
python -m app.sync_history_admin activate
uvicorn app.main:app --reload
```

Useful migration commands:

```bash
alembic current
alembic upgrade head
alembic downgrade -1
alembic revision --autogenerate -m "describe schema change"
```

Review autogenerated migrations before applying them.

With the API running on `http://127.0.0.1:8000`, start the browser application in another terminal:

```bash
cd frontend
cp .env.example .env.local
npm ci
npm run dev
```

Open <http://127.0.0.1:5173>. Vite keeps browser requests same-origin and proxies `/api` and
`/health` to the configured backend; no permissive development CORS middleware is required.

## Test

The default fast suite uses an isolated in-memory SQLite database with foreign-key enforcement. It
does not read or alter the development database. SQLite verifies functional sequence/cursor behavior
and atomic rollback, but it cannot verify PostgreSQL row-lock blocking or snapshot consistency:

```bash
source .venv/bin/activate
pytest
```

Run the frontend verification independently:

```bash
cd frontend
npm ci
npm run typecheck
npm test
npm run lint
npm run format:check
npm run build
```

The browser suite runs the same IndexedDB and synchronization scenarios on Chromium, Firefox, and
Playwright WebKit. Use a supported Ubuntu environment for all three engines or installed Chrome on
an older Mac. The [browser testing runbook](docs/browser-testing.md) records tested versions,
commands, compatibility limits, and FastAPI/PostgreSQL integration coverage.

```bash
cd frontend
npx playwright install --with-deps chromium firefox webkit
npm run test:e2e -- --project=chromium
```

The same suite, including its PostgreSQL-only mutation, snapshot, concurrent-push, and multi-device
protocol tests, can run against an ephemeral PostgreSQL test database whose name must end in
`_test`. Its migration test uses an isolated schema to exercise upgrades and downgrades through the
current schema:

```bash
docker compose --profile test build test
docker compose --profile test run --rm test
docker compose --profile test down
```

The name guard in `tests/conftest.py` prevents accidentally pointing `TEST_DATABASE_URL` at the
development database. You can also supply a PostgreSQL test URL directly:

```bash
TEST_DATABASE_URL='postgresql+psycopg://user:password@localhost:5432/relaynote_test' pytest
```

The direct command and Compose run the same suite; Compose additionally provisions the ephemeral
PostgreSQL service.

Run the complete fast benchmark matrix against an independently provisioned PostgreSQL volume and
real HTTP server:

```bash
# Configure the BENCHMARK_* placeholders in .env first.
./scripts/run-benchmarks smoke
```

This writes `benchmark-results/phase2c2-smoke.json` and
`benchmark-results/phase2c2-smoke.md`, then removes the benchmark containers and database volume.
Extended mode collects 100 measured samples per serial scenario and should be run on a dedicated,
stable machine:

```bash
./scripts/run-benchmarks extended
```

## Configuration and security choices

- No credential or signing key is stored in source control. Startup fails if `DATABASE_URL` or
  `SECRET_KEY` is missing, if an example placeholder remains, or if a signing key is shorter than
  32 characters. SQLite configuration is accepted only in the test environment.
- Passwords are length-validated, represented as Pydantic `SecretStr` values at the API boundary,
  and hashed with pwdlib's recommended Argon2 configuration.
- Login errors do not reveal whether an email is registered, and unknown users still perform a
  password-hash verification to reduce timing differences.
- Access tokens have fixed algorithm, issuer, audience, type, issued-at, expiry, and unique ID
  claims. They expire after 30 minutes by default.
- Request bodies are not logged by application code. Uvicorn's standard access log contains method,
  path, and status only; note content, passwords, and tokens are never intentionally logged.
- Emails are validated and normalized before storage. The database also enforces uniqueness,
  foreign keys, positive note versions and sync sequences, valid change types, and valid durable
  push outcomes.
- UUIDs prevent predictable public identifiers. PostgreSQL `TIMESTAMPTZ` columns and application
  defaults represent timestamps in UTC.

The legacy DELETE endpoint remains unconditional for Phase 1 compatibility. Batched push deletes
require a base version, so a stale device cannot silently override a newer edit.

## CI and deployment preparation

[RelayNote CI](.github/workflows/browser-tests.yml) runs frontend checks, PostgreSQL
integration tests, and the Chromium, Firefox, and WebKit matrix. Require the aggregate
`RelayNote required checks` status for releases. See the [CI verification runbook](docs/ci-verification.md)
for reproduction and hosted status.

The [deployment architecture](docs/deployment-architecture.md) compares two same-origin
hosting designs. The [security audit](docs/security-audit.md) ranks risks and identifies
public-launch blockers. The [operations runbook](docs/production-readiness.md) covers
retention, backups, database rewind and release rollback.

The [Phase 4B-0 runbook](docs/staging-preparation.md) describes the verified development
baseline, the local PostgreSQL privilege and restore drill, and the private staging gates.

## Browser conflict resolution

The browser compares saved local text and refreshed server state. The user can adopt the server
state, keep a separate copy, or submit a version-checked update. Every server-writing choice uses
a fresh operation UUID. The local acknowledgment transaction retires covered conflict evidence
after the server result is known. See the [frontend runbook](frontend/README.md#resolve-a-conflict).

The workspace’s **Conflict History** view preserves evidence on the originating browser. A user
can recover a separate note, download selected records, or permanently remove eligible evidence.
See [Conflict history and recovery](docs/conflict-recovery.md) for the export and removal contract.

Refresh tokens, revocation, rate limiting, account verification, production TLS/proxy settings, and
key rotation should be designed alongside the real deployment threat model. End-to-end encryption
requires a separate client-side key-management design and should not be claimed until implemented.
