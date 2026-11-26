# Synchronization performance benchmarking

RelayNote Phase 2C-2 provides a small Python benchmark harness for the existing synchronization
API. It is intended to make local measurements repeatable and to keep correctness checks attached
to every performance workload. It is not a production capacity claim or a replacement for a
distributed load-testing system.

## Architecture and isolation

`scripts/run-benchmarks` starts a dedicated Compose project defined by
`docker-compose.benchmark.yml`:

```text
Python benchmark runner
  -> HTTP over the internal Docker network
  -> one Uvicorn API worker
  -> PostgreSQL 16 with pg_stat_statements
```

The runner calls the public authentication, bootstrap, pull, note-read, and push endpoints. It does
not invoke application services directly. Direct database access is limited to fixture cleanup,
environment and statement metadata, and post-workload invariant checks.

The benchmark stack is separate from the development and test Compose projects. The database name
must end in `_benchmark`, and `BENCHMARK_ALLOW_RESET` must exactly equal that name before scoped
cleanup is allowed. Fixture users have the `relaynote-benchmark-` email prefix. The wrapper removes
only its dedicated project, containers, network, and named database volume on normal exit, failure,
or interruption. Generated reports remain in the host's ignored `benchmark-results/` directory.

The request recorder stores normalized HTTP paths, statuses, byte counts, and timing only. Note IDs
are normalized out of note-read paths, and it does not store credentials, bearer tokens, passwords,
request payloads, or note content. The benchmark API also disables Uvicorn access logging.

## Reproducibility and timing

The default seed is `20261122`. It drives stable UUID and varied content generation, and may be
overridden with `--seed`. A fixed workload is reproducible, but operating-system scheduling,
concurrent winner order, Docker activity, and cache state still introduce timing variance.

Each serial scenario has an explicit setup phase, warm-up requests, and measured requests:

- setup creates isolated users and fixtures and is reported as `setup_ms`, not request latency;
- warm-ups exercise the same path but are excluded from distributions and throughput;
- measurements use `time.perf_counter`, which is monotonic;
- HTTP request timeout and total runner deadline are configurable;
- every scenario validates its response and durable database invariants before it can pass.

The runner deadline starts after the benchmark process is launched. Image build, container startup,
and shutdown are intentionally outside application measurements and outside that deadline. The
request timeout bounds individual HTTP calls. These bounds help prevent runaway workloads but do
not make Docker engine failures interruptible by the Python process.

Percentiles use linearly interpolated Type-7 calculation. JSON retains the raw rounded samples plus
minimum, mean, p50, p95, p99, and maximum. The report marks p99 as descriptive unless at least 100
samples were collected. Even at 100 samples, p99 is a local estimate rather than a universal
service-level guarantee; compare repeated runs and variance on a controlled host.

## Workload matrix

| Category | Scenarios | Primary checks |
| --- | --- | --- |
| Bootstrap | 10, 100, 400, and 500 notes with alternating 256-byte and 4-KiB content; a near-5-MiB accepted response; 501-note and over-5-MiB rejection cases | Exact owned note IDs/counts and versions, snapshot sequence, response bytes, stable `413 bootstrap_too_large` boundary |
| Pull | Metadata pages containing 1, 10, 50, and 100 changes; complete GET hydration; 100 changes paginated 10 at a time | Strict gapless sequences, pinned snapshot bound, request count, current-state hydration versions |
| Push | Batches of 1, 10, 25, and 50 creates, valid updates, replays, stale conflicts, and mixed operations | Outcome/version rules, throughput, no sequence allocation for conflicts/replays, durable operation uniqueness |
| Concurrency | 1, 2, 4, and 8 devices for one user on distinct notes, independent users, same-note conflicts, and identical-operation retries | One explicit same-version winner, deduplicated retries, gapless per-user sequences, cross-user isolation |
| Failure | Client-side request delay, discarded successful push response, and rejected local pull commit | Delay separated from server time, idempotent recovery, no cursor advance after local failure |

Pull events are metadata-only. The reconciliation benchmark fetches `GET /api/v1/notes/{note_id}`
for each event and labels the body as current note state, which may be newer than the event. It does
not call that body a historical event payload. Raw pull latency and full reconciliation latency are
reported separately so the existing N+1 hydration cost is visible rather than hidden in pull
timing.

Concurrent cohorts use independent HTTP clients and a barrier before release. Same-user, distinct-
note updates measure the intentional per-user serialization point; independent-user cohorts provide
a comparison without that shared user row. Same-note candidates all use the same base version and
must produce exactly one applied result. Identical operation IDs must allocate exactly one sequence
and return replayed outcomes to the other callers.

## Metrics and correctness

Each scenario records:

- p50, p95, and p99 request or cohort latency;
- measured duration, HTTP requests, response bytes, requests/second, work items/second, and newly
  applied push operations/second;
- response status and normalized path counts;
- result outcome counts for applied, conflict, not-found, and replay paths where applicable;
- conflict, replay, and infrastructure-failure rates (unexpected infrastructure failures fail the
  run rather than becoming business outcomes);
- client JSON decoding time where it can be measured separately;
- PostgreSQL statement count and aggregate execution time from `pg_stat_statements`;
- categorized user read-lock, user write-lock, note write-lock, and other statement statistics.

`pg_stat_statements` is reset immediately before each measured scenario. Its statement counts are a
database-side approximation of query count and include the endpoint's authentication and transaction
work. Aggregate execution time for a locking statement can include time waiting on a row lock, so it
is a useful contention indicator, but it is not a complete lock-wait profiler and does not isolate
SQLAlchemy pool acquisition or every source of queueing. Raw SQL and bind values are not written to
the report.

Correctness assertions always run, independent of whether a budget file is supplied. They cover
gapless and unique per-user sequences, durable acknowledged changes, unique operation IDs, expected
conflict and replay counts, no duplicate mutation on retry, and user/event isolation. Expected
business conflicts are counted as outcomes; an unexpected HTTP, database, or transport failure
fails the run instead of being reported as successful work.

## Running the benchmarks

Docker with the Compose plugin is required. First configure independent benchmark credentials:

```bash
cp .env.example .env
python3 -c 'import secrets; print(secrets.token_urlsafe(48))'
```

Generate separate values for `BENCHMARK_POSTGRES_PASSWORD` and `BENCHMARK_SECRET_KEY`, then replace
their placeholders in `.env`. Keep `BENCHMARK_POSTGRES_DB` ending in `_benchmark`.

The fast smoke matrix uses one warm-up and three measured samples per serial scenario:

```bash
./scripts/run-benchmarks smoke
```

The extended matrix uses five warm-ups and 100 measured samples and is intended for a controlled,
dedicated machine:

```bash
./scripts/run-benchmarks extended
```

The defaults are deliberately overridable. `--workload` may be repeated; supported values are
`bootstrap`, `pull`, `push`, `concurrency`, and `failure`:

```bash
./scripts/run-benchmarks smoke \
  --workload pull \
  --pull-sizes 10,100 \
  --warmups 2 \
  --samples 30 \
  --seed 20261122 \
  --max-runtime-seconds 900

./scripts/run-benchmarks smoke \
  --workload push \
  --push-sizes 1,10,50 \
  --samples 20

./scripts/run-benchmarks smoke \
  --workload concurrency \
  --device-counts 1,2,4,8 \
  --operations-per-device 4
```

Other useful options are `--bootstrap-counts`, `--request-timeout-seconds`, `--output-json`, and
`--output-markdown`. Count options accept comma-separated unique integers within the corresponding
API limit. The full CLI can be inspected without starting the stack with:

```bash
python -m benchmarks run --help
```

## Reports and optional budgets

The default outputs are:

```text
benchmark-results/phase2c2-smoke.json
benchmark-results/phase2c2-smoke.md
benchmark-results/phase2c2-extended.json
benchmark-results/phase2c2-extended.md
```

JSON is the machine-readable source of raw samples, configuration, environment metadata, per-
scenario measurements, correctness checks, and generated reproduction commands. Markdown provides
the comparison table, measured bottleneck indicators, correctness summary, environment, and
limitations.

Latency and throughput budgets are opt-in. Put a file such as
`benchmark-results/example-budgets.json` in the mounted results directory:

```json
{
  "bootstrap_100": {
    "p95_ms_max": 100.0
  },
  "push_create_50": {
    "operations_per_second_min": 50.0,
    "requests_per_second_min": 1.0
  }
}
```

Then run:

```bash
./scripts/run-benchmarks smoke --budget-file /results/example-budgets.json
```

Supported keys are `p95_ms_max`, `p99_ms_max`, `requests_per_second_min`, and
`operations_per_second_min`. A correctness/configuration failure exits with status 1; a run that is
correct but violates an enabled budget exits with status 2. No latency budget is enabled by
default, because a threshold copied from one laptop or shared CI worker is not defensible.

For future regression enforcement, use a dedicated runner with pinned CPU and memory limits,
stable PostgreSQL/Docker/Python versions, minimal background load, and the same storage class.
Collect repeated extended baselines, quantify run-to-run variance, and set both absolute and
percentage tolerances before making budgets required in CI. Preserve the JSON artifacts so a
failure can be compared with its baseline rather than relying on one summary percentile.

## Measurement limitations

- Measurements use one Uvicorn worker and HTTP over a local Docker network without TLS, a reverse
  proxy, or internet latency.
- The named PostgreSQL volume uses Docker Desktop's VM storage. `fsync`, full-page writes, and
  synchronous commit are enabled, but this does not characterize a production SSD, managed
  database, replicas, or network-attached storage.
- Container cgroup CPU/memory values and software versions are recorded. Host thermals, power mode,
  competing processes, and all hardware details may not be observable from the container.
- Server serialization is included in end-to-end HTTP request latency. Client JSON decoding is
  measured separately where practical, but server serialization is not independently profiled.
- The in-memory device simulator deep-copies local state and is test infrastructure; its local
  commit cost must not be presented as a production client database measurement.
- Low-sample smoke percentiles are useful for plumbing checks and rough comparison only. Use
  repeated extended runs on a stable host for regression decisions.
- The harness bounds the selected workload; it does not model long-lived traffic, geographic
  latency, connection churn through a production proxy, or production-scale cardinality.
