# RelayNote release gate

## Phase 4A-3 private GitHub handoff

**Staging remains no-go. Hosted CI is unverified.** The private destination, initial commit,
push, and branch protection await owner approval. Private staging additionally requires a
green hosted check on the release SHA, justified disposition of blocking image findings on the
selected digest, separate runtime and migration roles, private HTTPS ingress, monitoring, and
a staging restore drill. Public signup has separate abuse, retention and rewind gates.
[Private GitHub handoff](github-preparation.md) · [Operational gates](production-readiness.md)

The local source audit reviewed the current Git index, unstaged and untracked source, and
ignored workspace paths. A separate filesystem walk was compared with the ignored set.
The 175-file allowlist and hashes are in `frontend/artifacts/reports/phase4a3/repository-audit/`.
The largest candidate is `frontend/package-lock.json` at 167,494 bytes.
The only binary in the allowlist is the visually reviewed synthetic browser screenshot in
`docs/screenshots/phase3a-notes.png`. It has no text or ancillary metadata chunks. The seed
benchmark case study is included. The eight generated benchmark files, traces, raw browser
reports, virtualenv, dependencies, build output, caches, and both local environment files are
excluded. There are no database dumps, local DB files, conflict exports, SSH keys, or oversized
blobs in the allowlist. Gitleaks reported no findings in the exact proposed tree, the index, reachable commit history,
or the three unique trees under four local tooling refs. A one-ref push keeps the tooling
refs local. The foundation commit includes non-no-reply author and committer email metadata
that requires approval to share. [Exact source review procedure](github-preparation.md)

The Phase 4A-3 Linux verification used a fresh Ubuntu 24.04 Playwright container with
Playwright 1.65.1 and a disposable FastAPI/PostgreSQL stack. The launch, navigation, IndexedDB
and close probe passed on all three engines. FastAPI readiness returned HTTP 200 from the
browser container. The focused run passed all nine cases. One full uninterrupted invocation
completed 57 cases with 56 passes and one Firefox timeout in the lost-acknowledgment case.
Chromium and WebKit each passed 19/19 and Firefox passed 18/19. CPU pressure before that run
measured 13.64% in the ten-second window, with zero OOM kills recorded after the run. These
conditions differ from Phase 4A-2 and do not establish the cause of its historical failures.

An instrumented two-case Firefox reproduction passed once and failed once. In the failed
case, Playwright located **Retry synchronization**, then reported that the button detached
during the click. The automatic replay could settle before the manual click after the
fixture opened the response gate. Both contexts closed in the reproduction. The fixture
now holds the replay response until the click completes. The original assertions about the
operation and note UUIDs, idempotent replay, preserved text, and convergence remain in place.
All three focused Firefox checks passed after that change, with a fresh account per case and
zero automatic retries. The final uninterrupted Linux matrix passed **57/57** with exit code
`0`, including 19 cases per engine and 27 live PostgreSQL cases. The strict reporter recorded
no skips or retries. This is local Docker evidence using the Playwright image's Node 26.13.1.
Hosted CI uses the pinned Node 24.13.0 toolchain and remains unverified.

Workflow validation passed Actionlint and Bash syntax checks. The workflow's selection matched
10 synthetic and nine live cases per engine. The
fixture wrapper accepted an authenticated query on PostgreSQL, propagated exit code `37`
from a failing command, and removed both test containers. The 126 Vitest tests, TypeScript,
ESLint, Prettier, and the proposed snapshot's whitespace check passed. The 116-test Python
regression result is carried forward from Phase 4A-2.

The image's layer inventory matched the Phase 4A-2 scan. It reported zero Critical findings
and 49 High package matches across 13 advisory IDs. The Debian tracker still lists all 13 as
affected in trixie with no fixed release for that suite. The owner decision remains pending.
[Container advisory dispositions](container-triage.md)

## Phase 4A-2 historical evidence

**No-go for staging.** A green hosted run for the release SHA, owner disposition of the
selected image's High findings, and private staging controls are still required. No remote
was configured and no hosting resources were provisioned.

## Timeout evidence

| Symptom | Evidence and disposition |
| --- | --- |
| Chromium Conflict History recovery | The Linux trace reproduced the 60-second case deadline after the recovery had been persisted and the `Open or restore note` locator was visible, enabled, and stable. The action was still in progress after scrolling. The same assertions passed on installed Chrome. The trace supports slow action execution on this runner and does not demonstrate failed recovery. |
| Cross-tab actionability | Installed Chrome found the primary tab's `Sign out` button but did not complete the click after opening its peer. A later trace found the peer button and waited for its stability. The fixture activates the tab before working in it. Both tabs retain independent sessions and share browser storage. |
| Download event | Installed Chrome initially received no event after the UI said the export was requested. The host also timed out on a standalone HTTP attachment, data URL and Blob. The UI now prepares a Blob and offers a native download link with no timed revocation. The browser test still opens the saved file and checks its metadata, content and lack of secrets. |
| Firefox startup and teardown | The focused recovery case exhausted the 30-second page setup deadline, then produced a `Browser.removeBrowserContext` SessionStore error involving `_maybeDontRestoreTabs`. The standalone project's first four cases also stopped at `page.goto` before assertions. There is no confirmed exact upstream fix for the protocol error. |
| WebKit startup and live stalls | The standalone WebKit launch hit a 15-second diagnostic deadline before the test page or the API. Chromium and Firefox did the same under load. The focused WebKit recovery failed setting up its page. Its live case loaded the sign-in form, located `Register`, and stalled waiting for the control to be stable before any registration request. |
| Installed Chrome live push | The first full Chrome run reached 18/19. The final case's five-second workspace assertion expired while the registration form was busy. The fixture now waits for the existing bootstrap HTTP 200 before asserting workspace visibility. The total test deadline stays at 60 seconds. A subsequent complete Chrome run passed 19/19. |
| Backend readiness | The old development API rejected its example `DATABASE_URL` and signing key and repeatedly exited. It was paused for the clean verification attempt. The isolated PostgreSQL API applied the migrations and returned HTTP 200 from both the browser container and the host. The first probe occurred before the listener started. |
| Local resource limits | The Docker guest has four CPUs and about 3.82 GiB of RAM. `/proc/pressure/cpu` showed up to 80.56% some pressure over a ten-second window. The browser container recorded zero OOM kills and had 256 MiB of shared memory available. This confirms CPU contention during the probes and does not identify the root of every old timeout. |
| Workspace lock cleanup | The test could issue its release signal before the queued callback's listener existed and then await the stranded task. The fixture now records release before notifying. Pending lock callbacks also check that release marker. This hardens failure cleanup while retaining the coordination assertions. |

Phase 4A's saved JSON contains statuses and durations. Its individual raw failure traces
were unavailable for this review. Causes above come from this phase's probes and traces.
The checks kept one worker and zero retries, and per-test deadlines were unchanged.

## Browser runs

| Run | Selected | Passed | Timed out | Other failures | Unrun | Exit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Combined Linux matrix, 12-minute overall budget | 57 | 5 | 5 | 1 | 46 | 1 |
| Standalone Linux Chromium, six-minute overall budget | 19 | 1 | 3 | 0 | 15 | 1 |
| Standalone Linux Firefox, six-minute overall budget | 19 | 0 | 4 | 0 | 15 | 1 |
| Standalone Linux WebKit, six-minute overall budget | 19 | 3 | 1 | 2 | 13 | 1 |
| Installed Chrome before the bootstrap fixture adjustment | 19 | 18 | 0 | 1 | 0 | — |
| Installed Chrome after the adjustment | 19 | 19 | 0 | 0 | 0 | 0 |

The combined Linux invocation only reached Chromium. Bundled Playwright ran on Ubuntu 24.04
in Docker Desktop on Intel macOS 12.7.6. The full installed run used Chrome 150.0.7871.125
and included nine live PostgreSQL cases. A separate six-case Linux diagnostic hit deadlines
in both selected cases on each engine. The one-case installed Chrome rerun passed and is
separate from the 19-case result. Hosted GitHub Actions and Apple Safari remain unverified.
The initial Chrome report recorded a failed result before the local shell wrapper stopped
while recording its exit code.

The standalone WebKit passes covered keyboard accessibility, IndexedDB note and cursor
rollback, and Web Locks. The later failures included a browser evaluation deadline in the
two-tab reservation scenario and a sign-in click deadline before the history export checks.

## Regression and image evidence

- Frontend type checking, ESLint, Prettier, and Vite build passed. Vitest passed 126
  tests with 84.70% line coverage. The installed-Chrome focused registration and
  offline-push rerun passed after the bootstrap wait was added.
- The Docker Compose PostgreSQL suite passed all 116 tests with 96% application coverage.
  Ruff, formatting, `pip check`, migrations to `20261120_0003`, and `alembic check` passed.
- `actionlint` 1.7.12 and Bash syntax checks passed. Gitleaks 8.30.1 reported no
  findings in the eligible worktree files, the staged snapshot, or the one reachable commit scanned.
  Repeat the scans on the exact staged snapshot before pushing it. npm audit reported zero
  advisories for the frontend lock.
- The fresh Trivy comparison reports **53 → 49 High matches**, **13 → 13 distinct
  High advisories**, and **0 → 0 Critical matches**. The Bookworm alternative had
  two Critical and 100 High matches and reintroduced an unfixed Zstandard advisory.
  No risk acceptance was recorded. [Per-advisory evidence and digest](container-triage.md)
- The selected non-root runtime has no effective or bounding capabilities and sets
  `NoNewPrivs` when launched with the documented flags. `mount` and pip were absent.
  The image passed a fresh HTTP probe for readiness, registration, sign-in, push,
  replay and bootstrap against disposable PostgreSQL. An earlier startup probe did
  not reach readiness within its local deadline.

## Changed paths

- Runtime and CI settings in `Dockerfile`, `docker-compose.yml`,
  `.github/workflows/browser-tests.yml`, `scripts/with-ci-postgres`, and `scripts/ci-live-browser`.
- Browser setup and tests in `frontend/vite.config.ts` and `frontend/e2e` files
  `browser-storage.spec.ts`, `conflict-history.spec.ts`, `live-browser-storage.spec.ts`,
  `live-push.spec.ts`, and `privacy-reporter.ts`.
- Export changes in `frontend/src/App.tsx`, `frontend/src/domain/conflictExport.ts`,
  `frontend/src/components/ConflictHistory.tsx`, and `frontend/src/components/ConflictHistory.test.tsx`.
- Documentation in `docs/browser-testing.md`, `docs/ci-verification.md`,
  `docs/conflict-recovery.md`, `docs/container-triage.md`, `docs/production-readiness.md`,
  `docs/release-gate.md`, and `docs/security-audit.md`.

## Required next action

Approve one existing private GitHub remote, review the exact staged snapshot and history,
and run the full workflow for a single commit on Ubuntu 24.04. Keep application deployment
outside that workflow. Inspect fresh failure evidence if any job is red. After the CI gate
passes, resolve the independent staging controls and obtain a recorded decision on the
container's residual risks. [CI commands](ci-verification.md) · [Staging controls](production-readiness.md) · [Advisory triage](container-triage.md)
