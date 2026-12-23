# Phase 4B-2C browser qualification

The original Phase 4B-2B reports show two complete installed-Chrome runs at
18/20. The failing cases changed between runs. They show assertion categories
and elapsed times. The retained Conflict History screenshot shows that the
test had reached the prepared export link. That narrows the failure to the
download path without identifying the failing Playwright call. The older
Firefox and WebKit reports show that the stale-history cases reached the
test deadline.

Qualification runs use a disposable PostgreSQL database, independently
initialized test ledger, generated credentials, synthetic accounts, one
worker, and zero retries. The local Chrome workflow gives its API a loopback
port. The Linux browsers connect to an API on a Docker-only network. The
privacy report captures recognized API paths, status codes, lifecycle
transitions and timing. It excludes console message bodies, query strings,
network bodies and browser storage. The diagnostic screenshot masks
workspace text. Full Playwright traces can capture credentials and
application data, so qualification uses the structured trace.

The four-core Mac had about 7.4 GB of swap in use during the resumed run.
Docker Desktop's backend process used roughly 275% to 300% CPU. The
observations coincide with slow API initialization and unrelated test
timeouts in browser and unit suites. They leave individual timeout causes
unproven. API readiness checks finish before Playwright starts. The harness
keeps existing Playwright time limits and sets one worker with zero retries.

A browser qualifies only after two consecutive complete runs pass. Check the
Playwright exit code and the report for every project. No focused result
counts toward this gate. Confirm iPhone Safari separately on approved
physical hardware.

## Test fixture changes

- Stale history is staged while the application is offline, inside the same
  workspace lock used by synchronization. Before this change, the fixture
  could insert a ready create into IndexedDB while the initial online
  synchronization flight was inspecting the queue. It also waited only for
  an HTTP 409, so an unexpected status or missing request would look like the
  same timeout. The test now asserts the exact server status and error code
  separately, then verifies that the frozen operation and recovery warning
  survive reload without another submission.
- The pinned-window reader takes a workspace barrier after its initial pull.
  This waits for the IndexedDB commit and release of the lock before the
  writer seeds changes. The original assertions still require the same
  sequences and snapshot, and require the concurrent write to appear only on
  the following pull.
- The lost-response fixture waits for Playwright to finish dropping the
  first acknowledgment before reloading. It still asserts that the backend
  applied the first copy and that the post-reload request reuses that
  operation and returns a replay.
- The Conflict History test checks that the export has an assigned Blob URL,
  activates the ready link with the keyboard, and checks the same native
  download event, filename, and exported content.

These changes address observable fixture ordering. A historical failure
without a detailed trace remains unresolved as to cause. In particular, a
passing focused run cannot assign a root cause to a different full run.

For an isolated test database with the required environment already set, run
the entire suite with the existing launcher:

```bash
RELAYNOTE_ALL_E2E=1 RELAYNOTE_QUALIFICATION_EVIDENCE=1 \
RELAYNOTE_BROWSER_REPORT=artifacts/reports/qualification.json \
  bash scripts/ci-live-browser --workers=1 --retries=0
```

Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to the known installed Chrome
executable for the Mac run. On a supported Linux setup, leave it unset and
install the project's pinned Playwright Chromium, Firefox, and WebKit builds.
Use a fresh disposable database per qualification environment. Run twice
and save each report to a distinct path. Use
`RELAYNOTE_E2E_PRESTARTED_VITE=1` only if the fixture owns the loopback
Vite process and has already confirmed an actual module response. API and
frontend readiness requirements apply before browser time starts.

## Diagnostic results

- **Conflict History.** Installed Chrome read the expected clipboard text and
  the export link had a Blob URL. No download event followed. An independent
  loopback HTML page with no RelayNote code reproduced the failure in Chrome
  150.0.7871.125. The browser dispatched the action and requested a synthetic
  HTTP attachment. Neither the attachment nor a separate Blob export produced
  a Playwright event, a download protocol event, or a local file. This
  isolates the reproduced failure to the installed browser and its test
  environment. The underlying browser or host cause is still unknown.
- **Stale-history recovery.** In the focused Chrome failure, real registration,
  login and bootstrap returned success. The workspace was still opening when
  the test ran out of time. The fixture had not yet staged the old cursor,
  so that run gives no evidence about browser-side quarantine. The backend
  restore drill separately confirmed stale request refusal.
- **Pinned pagination.** The reader obtained its pinned first response.
  The writer's seeding batch took over 40 seconds from the preceding writer
  bootstrap and the test expired while the writer was inserting the concurrent
  change. The fixture now waits for the reader's first local commit. The
  report does not establish an application pagination defect.
- **Lost-response replay.** The first server operation was applied and the
  response was deliberately lost. The reader reloaded and closed before the
  trace reached the resumed resolution. The run also hit the overall test
  deadline. The exact failing action remains unresolved.
- **Fixture startup.** One qualification attempt stopped before cases started
  because the API did not reach readiness. A configuration error prevented
  both Linux attempts from loading the suite. The undefined Vite setting
  was corrected. Attempts that stop during setup count as unrun.

## Completed qualification results

The first warm installed-Chrome run completed 16 of 20 tests. The next full
run passed 20 of 20 with zero retries. After the pagination seeding was moved
into a bounded fixture, the revised complete run also passed 20 of 20 with
zero retries. The two passing runs used different fixture revisions, so a
second full run on the final fixture is still required for repeatability.
The focused stale-history test passed in Chrome. Focused Firefox and WebKit
attempts each timed out in fixture setup before recovery assertions began.
The full Linux matrix did not finish. A bounded attempt recorded 12 Chromium
failures before the runner timed out, and Firefox and WebKit remained unrun.
The current environment could not reconnect to the Docker daemon on the
subsequent verification attempt. Browser qualification remains open.

The latest PostgreSQL regression completed 128 tests with 86% application
coverage. The controlled restore drill passed with runtime privilege checks
and generation fencing. The gateway-only TLS probe passed. The full Compose
smoke in this phase failed its API readiness check and requires a fresh run.

## Proposed integration

The recorded local branch is `phase-4b-0-staging-preparation` at
`a4c83dd1c9ca39262f753c75c11f17ca8a9d2956`. The local `origin/main`
tracking ref points to `76b84624561bb2f1f4cfc5bdee2bad62ba6aef77`.
Its only changed path relative to the baseline is `README.md`. The read-only
GitHub check during this phase returned the same SHA. Recheck it before
integration.

After approval, prepare a separate worktree on a feature branch named
`phase-4b-private-access-qualification` starting at verified `origin/main`.
Review and transfer tracked and untracked source changes from the original
worktree. Reconcile the root README using its baseline, current local file and
new upstream file. Preserve upstream README content and the local Phase 4B
instructions. Keep test reports, local artifacts, secrets and certificates
outside the patch. Review the result with Git's whitespace and integrity
checks before preparing any commit.

Proposed commit order:

1. Isolated PostgreSQL role separation, permissions and staging drill.
2. Restore-generation ledger and witness, fenced API, and client recovery.
3. Experimental same-origin HTTPS stack, disposable database image, and
   documented private-device enrollment procedure.
4. Browser qualification fixtures, diagnostics, evidence and risk disposition.

Verify the grouped commits on the separate feature branch. The canonical
development checkout, original development history and sanitized release copy
stay in place. Commits, push, and the PR each require authorization.
