# Browser testing and compatibility

Playwright **1.65.1** is pinned in both the frontend manifest and lockfile. The browser projects
use its matching Chromium, Firefox, and WebKit builds. The WebKit project exercises the engine
in Playwright’s Linux build. Apple Safari, iOS devices, and Safari’s OS-level integration
require separate validation. [Playwright browser documentation](https://playwright.dev/docs/browsers)

## Test suites

| Scope | Coverage |
| --- | --- |
| Synthetic browser and IndexedDB | Multiple offline edits, identical queue after reload, atomic rollback of note and pinned cursor, same-origin Web Locks, competing conflict resolutions, account switching, history filtering and reload, clipboard denial, export and archive removal, keyboard navigation and reduced motion |
| Live FastAPI and PostgreSQL | Two-context create, versioned updates and deletion, pinned pulls during server writes, three manual resolutions, replay after a lost acknowledgment, history recovery on reconnect, and same-ID two-tab retries after a local IndexedDB commit fails |
| Vitest | Application, repository and controller behavior with fake IndexedDB for deterministic fault injection |

Each live test registers disposable accounts. Use a separate PostgreSQL database with no
personal data. The browser suite verifies engine behavior using actual IndexedDB. Its synthetic
tests either script responses or call the existing storage layer directly.

## Phase 3C-2 compatibility results

For the current release gate and broader verification, see [CI verification](ci-verification.md).

Local verification used an Intel Mac with macOS 12.7.6, the matching Playwright Docker
image on Ubuntu 24.04.5 x86-64, and an isolated FastAPI instance using Python 3.12.16
and PostgreSQL 16.16. Each measured project ran eight local browser cases and nine live cases.

| Tested browser | Operating system | Local browser cases | Live PostgreSQL cases | Web Locks and clipboard |
| --- | --- | ---: | ---: | --- |
| Chromium 159.0.8154.6 | Ubuntu 24.04.5 | 8/8 | 9/9 | Native lock queue and exact clipboard readback |
| Playwright Firefox 159.0 | Ubuntu 24.04.5 | 8/8 | 9/9 | Native lock queue and successful native clipboard write |
| Playwright WebKit 27.2 | Ubuntu 24.04.5 | 8/8 | 9/9 | Native lock queue and successful native clipboard write |
| Installed Google Chrome 150.0.7871.125 | macOS 12.7.6 | 8/8 | 9/9 | Native lock queue and exact clipboard readback |
| Apple Safari desktop and mobile | macOS and iOS | Unverified | Unverified | Native application and system integration require separate testing |

The complete Linux run passed 47 of 51 instances. Four cases passed on focused reruns
after extending bounded waits for account switching, pull convergence, and browser teardown.
The installed-Chrome run passed 16 of 17, and the comparison fetch and replay case passed
on rerun. The final forced fallback test passed on all engines. Installed Chrome needed a
longer fixture startup allowance on the last run. This test uses the real per-tab lock,
two tabs, and PostgreSQL with a local IndexedDB rollback after server commit.
JSON download integrity and denied-clipboard fallback passed on every tested engine.
Clipboard readback was measured on Chromium and installed Chrome.

The frontend passed 126 Vitest cases with 84.14% line coverage, strict TypeScript, ESLint,
Prettier, and the production build. The Docker Compose PostgreSQL suite passed 106 tests with
97% backend coverage, and Alembic reported no schema drift. Hosted GitHub Actions execution
is unconfirmed.

## Supported Linux runner

Use Ubuntu 24.04 x86-64. With Node 24.13.0, install the checked-in dependency and browser
versions. [Playwright platform requirements](https://playwright.dev/docs/intro#system-requirements)

```bash
cd frontend
npm ci
npx playwright install --with-deps chromium firefox webkit
npm run test:e2e -- --project=chromium --workers=1 --grep-invert 'live-[^ ]+\.spec\.ts'
npm run test:e2e -- --project=firefox --workers=1 --grep-invert 'live-[^ ]+\.spec\.ts'
npm run test:e2e -- --project=webkit --workers=1 --grep-invert 'live-[^ ]+\.spec\.ts'
```

Start the [isolated API and database](../frontend/README.md#live-postgresql-browser-tests).
From another terminal, choose an engine or omit `--project` for the full matrix.

```bash
cd frontend
VITE_DEV_API_TARGET=http://127.0.0.1:58000 RELAYNOTE_LIVE_E2E=1 \
  npm run test:e2e -- --project=webkit --workers=1 'e2e/live-'
```

On macOS 12, the installed-Chrome override selects only the Chromium project. For Firefox and
WebKit on an older host, run the matching
[`mcr.microsoft.com/playwright:v1.65.1-noble` image](https://playwright.dev/docs/docker)
and put it on the same isolated Docker network as the test API. To reproduce the Linux
matrix from the repo root with Docker, use a fresh disposable Compose project. Copy the
frontend source into the browser container so Docker Desktop file sharing and host
`node_modules` do not participate in browser runs.

```bash
export POSTGRES_DB=relaynote_browser POSTGRES_USER=relaynote POSTGRES_PORT=55432
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export SECRET_KEY="$(openssl rand -hex 48)"
docker compose -p relaynote_browser_e2e up -d --wait db
docker build --target runtime -t relaynote-browser-api:local .
docker run --rm -d --name relaynote-browser-api --network relaynote_browser_e2e_default \
  --cap-drop=ALL --security-opt=no-new-privileges \
  -e ENVIRONMENT=test -e SECRET_KEY \
  -e DATABASE_URL="postgresql+psycopg://relaynote:$POSTGRES_PASSWORD@db:5432/$POSTGRES_DB" \
  -e SYNC_HISTORY_FILE=/tmp/relaynote-browser-history.json \
  relaynote-browser-api:local sh -ec '
    alembic upgrade head
    python -m app.sync_history_admin initialize
    python -m app.sync_history_admin bind --previous unbound
    python -m app.sync_history_admin activate
    exec uvicorn app.main:app --host 0.0.0.0 --no-access-log
  '
docker exec relaynote-browser-api python -c 'import time, urllib.request
for attempt in range(30):
    try:
        urllib.request.urlopen("http://127.0.0.1:8000/ready", timeout=1).close()
        break
    except OSError:
        time.sleep(1)
else:
    raise SystemExit("FastAPI did not become ready")'
docker run -d --init --shm-size=256m --network relaynote_browser_e2e_default \
  --name relaynote-browser-runner -w /work/frontend \
  mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579 \
  sleep infinity
COPYFILE_DISABLE=1 tar -C frontend -cf - src e2e index.html package.json package-lock.json \
  tsconfig.json tsconfig.app.json tsconfig.node.json vite.config.ts playwright.config.ts \
  | docker exec -i relaynote-browser-runner tar -xf -
docker exec relaynote-browser-runner npm ci
docker exec -e CI=1 -e RELAYNOTE_REQUIRE_BROWSER_PASS=1 -e RELAYNOTE_LIVE_E2E=1 \
  -e VITE_DEV_API_TARGET=http://relaynote-browser-api:8000 \
  -e RELAYNOTE_BROWSER_REPORT=artifacts/reports/matrix.json \
  relaynote-browser-runner npm run test:e2e -- --workers=1 --reporter=./e2e/privacy-reporter.ts
# Preserve the preceding exit code separately from artifact copy and cleanup.
matrix_status=$?
mkdir -p frontend/artifacts/reports
docker cp relaynote-browser-runner:/work/frontend/artifacts/reports/matrix.json \
  frontend/artifacts/reports/linux-matrix.json
docker rm -f relaynote-browser-runner
docker stop relaynote-browser-api
docker compose -p relaynote_browser_e2e down -v
unset POSTGRES_PASSWORD SECRET_KEY
test "$matrix_status" -eq 0
```

For a standalone full project, add `--project=chromium`, `--project=firefox` or
`--project=webkit` to the Playwright command. For an installed-Chrome run, set
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to the executable and use the isolated loopback API
from the [frontend runbook](../frontend/README.md#live-postgresql-browser-tests). Live
coverage is present only when `RELAYNOTE_LIVE_E2E=1` and an isolated API is ready.

## Interpreting results

- Clipboard behavior depends on browser permissions and user activation. A denied write
  announces the failure and focuses a labeled, read-only field with the preserved text
  selected for the platform’s copy shortcut. JSON downloads are checked for filename,
  selected records, content integrity, and absence of credentials and other accounts’ records.
- The cross-tab lock test observes the browser’s native Web Locks queue. The live fallback test
  forces the code path without cross-tab coordination and proves that identical frozen
  operation IDs reuse the committed server result. Distinct operation IDs can have different
  effects. Version checks and transactional conflict reservations govern those races.
- Already-loaded pages can edit while the network is unavailable. Reload recovery verifies
  persisted state after the app assets load again. This includes scripted tests that keep
  assets reachable while emulating an offline workspace. RelayNote has no service worker,
  and an offline hard reload can fail to load the application.
- Browser eviction, cleared site data, profile or device loss, and private-browsing session
  teardown can remove IndexedDB content. Committed local drafts and conflict history still
  depend on browser storage retention. Content that has not completed the autosave
  transaction can be lost on an abrupt close. Conflict history is browser-local.
- Keyboard, focus, semantic roles and reduced motion are automated checks. Manual assistive
  technology testing and OS clipboard permissions require separate verification.

## Diagnosing timeouts

1. Use one worker. On a slow Docker Desktop host, finish image builds and scans before timing
   the browser. Record guest CPU pressure (`cat /proc/pressure/cpu`), OOM events and `/dev/shm`
   capacity. Host load by itself does not identify a stuck browser operation.
2. Probe the engine against a tiny local HTTP page and IndexedDB before involving Vite or the
   API. Distinguish launch, new page, DOM readiness, storage and browser close. Check the
   isolated API's `/ready` from the browser runner before live scenarios.
3. Read the failure's exact Playwright step. A located control whose click never finishes
   points to actionability or scheduling. It does not establish a selector mismatch or an
   IndexedDB failure. Use the synthetic trace locally and keep live credentials and response
   bodies out of artifacts.
4. Compare a download timeout with a plain HTTP attachment in the same browser. The history
   UI prepares the Blob first and exposes a native download link, which removes dependence on
   an asynchronous synthetic click and timer-based revocation. The test still reads and
   validates the actual downloaded file.
5. A failed or timed-out scenario keeps the gate red. A focused passing run aids diagnosis.
   The release gate requires all selected tests from a clean full invocation and the hosted
   checks on the same SHA. [Release verification](ci-verification.md)

## CI

[Browser integration](../.github/workflows/browser-tests.yml) selects one engine per Ubuntu
job, with at most two matrix jobs and one Playwright worker per job. It pins Node, Python,
Playwright and the PostgreSQL image, uses an isolated database on tmpfs, and generates
credentials for each job. CI publishes JSON containing scenario names, statuses, durations and
static capability results. It includes the expected count and failed step category when
available. It retains failure screenshots and traces for synthetic fixtures only. Live tests
omit screenshots and raw traces because inspection files can expose note text and
authorization headers.

## Phase 4B-2C qualification

Use the [qualification procedure and evidence](browser-qualification.md)
for restore-history, pinned pagination, conflict replay, and browser-local
export cases. The qualification mode records fixed workflow markers and
recognized HTTP statuses. It retains masked failure screenshots and excludes
browser storage and raw network payloads.
