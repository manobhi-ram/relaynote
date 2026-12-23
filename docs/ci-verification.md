# CI verification

The private repository's audited SHA `a4c83dd1c9ca39262f753c75c11f17ca8a9d2956` passed all six
hosted jobs. The newer SHA `76b84624561bb2f1f4cfc5bdee2bad62ba6aef77` failed Chromium, Firefox
and the required aggregate check. Apply the gate to the exact commit proposed for release.
[Audited run](https://github.com/manobhi-ram/relaynote/actions/runs/46167062435)
· [Newer main run](https://github.com/manobhi-ram/relaynote/actions/runs/46167651098)
· [Development branch and PR procedure](staging-preparation.md#canonical-development-workspace)

[RelayNote CI](../.github/workflows/browser-tests.yml) runs on Ubuntu 24.04 x86-64. It pins Node
24.13.0, Python 3.12.16, Node 24-based actions by commit, the npm lock, Python requirements,
Playwright browser revisions and the PostgreSQL image digest. The backend runner creates a disposable PostgreSQL database
with generated credentials, runs dependency and Ruff checks, applies Alembic, and runs the
entire pytest suite. The frontend runner checks types, lint, formatting, coverage and the
production build.

Each browser matrix entry has one worker, zero retries, synthetic browser checks and its own
live FastAPI/PostgreSQL checks. The strict reporter fails an incomplete run, including any
skipped case. Trace and screenshot artifacts use synthetic HTTP fixtures. Live reports
publish test names, outcomes, timing and allowlisted capability annotations. Raw live traces
and screenshots can carry authorization headers or editor data, so the live suites disable
those artifacts. PostgreSQL runs on tmpfs and gets removed when the job command exits.

The browser runner disables HMR and file watching and binds to a strict port. The multi-context tests close
contexts in order, and recovery asserts a committed push response before starting the
receiving device's pull. Conflict History checks split export and recovery so each verifies
its state without sharing a long UI scenario's deadline. This targets the earlier WebKit
teardown and visibility deadline failures and a history timeout during the first Phase 4A
attempt. Reproduce timing failures with the entire affected project. Use the synthetic failure
artifacts to diagnose any affected local scenario. A passing focused rerun cannot green the
required check.

Synthetic and live jobs still use one worker per engine. A failed synthetic step leaves the
job red and allows the independent live step to report its result if tooling installed
successfully. Each hosted job gets a separate Ubuntu VM. CI records CPU, memory, and shared
memory information before tests. On failure an independent, bounded browser probe reports
launch, page creation, navigation, IndexedDB, and close timings using a synthetic loopback
origin. The browser test status still gates the job. Artifact paths are explicit and live
uploads are limited to outcome summaries.
[GitHub runner resources](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) · [Release verification](release-gate.md)

## Reproduce on Linux

Use Docker Engine and the toolchain versions above. These commands create test-only databases.
From the repository root:

```bash
python3.12 -m venv .venv-ci
source .venv-ci/bin/activate
python -m pip install -r requirements/test.txt
bash scripts/with-ci-postgres bash scripts/ci-backend

(
  cd frontend
  npm ci
  npm run typecheck
  npm run lint
  npm run format:check
  npm run test:coverage -- --maxWorkers=2
  npm run build
  npx playwright install --with-deps chromium firefox webkit
  RELAYNOTE_REQUIRE_BROWSER_PASS=1 RELAYNOTE_BROWSER_REPORT=artifacts/reports/synthetic.json \
    npm run test:e2e -- --workers=1 --grep-invert 'live-[^ ]+\.spec\.ts' \
    --output=artifacts/synthetic --reporter=./e2e/privacy-reporter.ts
)
bash scripts/with-ci-postgres bash scripts/ci-live-browser --workers=1
```

CI runs the browser commands with one selected project per job. On macOS 12, use the
[Linux Docker reproduction](browser-testing.md) for the three-engine matrix. The installed
Chrome override remains available for development on that host.

From `frontend/` on Linux after installing browsers, isolate engine startup and storage with
`timeout --kill-after=5s 45s node scripts/browser-probe.mjs firefox`.
Select `chromium` or `webkit` to compare engines under the same runner conditions. The last
JSON phase and the exit status identify where a deadline occurred.

Run dependency and runtime-image checks from the correct workspace:

```bash
npm --prefix frontend audit
python -m pip check
# Install pip-audit in a separate tool environment.
pip-audit --no-deps --disable-pip -r requirements/runtime.txt
pip-audit --no-deps --disable-pip -r requirements/test.txt
docker build --target runtime -t relaynote:scan .
trivy image --scanners vuln relaynote:scan
```

## Phase 4A baseline

| Check | Result |
| --- | --- |
| Frontend | 126 Vitest tests, 84.14% line coverage. TypeScript, ESLint, Prettier, and the Vite production build passed. |
| PostgreSQL | 116 tests with pytest 9.0.3 and PostgreSQL 16.16 in Docker Compose, including all 10 new security checks. Backend coverage reported 96%. |
| Backend diagnostics | Ruff check and formatting passed. Alembic migrated a fresh database to `20261120_0003` and reported no schema drift. A disposable dump/restore preserved a tombstone, cursor, change log and replay records. |
| CI wiring | actionlint 1.7.12 and shell syntax checks passed. All four pinned action manifests use Node 24. An intentionally skipped live browser case produced a failed strict-gate report and exit code 1. |
| Linux browser matrix | **Not green.** The full 57-case invocation was interrupted after repeated deadlines, with 20 passed, seven timed out and 30 unrun. Chromium finished 18/19, with all nine live cases passing. Firefox reached eight cases with two passing. The run ended before WebKit. |
| Targeted browser check | The live rollback-and-replay case also hit its 90-second test deadline on Firefox and WebKit, during browser setup or sign-in. These runs did not satisfy the full gate. |
| Package advisories | npm audit and pip-audit found no known direct or transitive package advisories in the checked lock sets after updating pytest. The image scan also inspects installer-vendored dependencies and OS packages. [Image findings](security-audit.md) |
| Final runtime image | The rebuilt container started as a non-root user, reached PostgreSQL readiness, and returned 404 for production OpenAPI. Trivy 0.76.2 reported zero Critical findings and zero Python package findings. It reported 53 High, 76 Medium, 77 Low, and 17 Unknown Debian package/advisory matches. The 53 High matches cover 13 advisory IDs. [Image findings](security-audit.md) |

The Linux run used the pinned Playwright Ubuntu image on an Intel macOS 12.7.6 Docker host.
The pre-existing development API container restarted at least 154 times during local
verification. This coincided with host resource contention. It does not establish the cause
of each browser deadline. The complete browser gate still requires a clean run. A targeted
engine check is separate evidence.

## Hosted status and transfer checks

Hosted execution is **unverified**. This checkout has no remote. The handoff covers the exact
reviewed tree, approved private repository creation and one-commit push, verification of a
single hosted run, and configuration of the `RelayNote required checks` protection.
[Private GitHub handoff](github-preparation.md)
