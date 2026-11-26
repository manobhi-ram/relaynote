# RelayNote synchronization performance baseline

This case study records the verified RelayNote 0.6.0 Phase 2C-2 smoke benchmark. It is a local
engineering baseline for comparison and bottleneck discovery, not a production capacity claim or
a service-level objective. The machine-readable source is the generated
`benchmark-results/phase2c2-smoke.json`; the complete generated table is in
`benchmark-results/phase2c2-smoke.md`.

## Method and statistical limits

The harness used fixed seed `20261122`, one warm-up, and three measured samples per serial
scenario. Setup and fixture creation were excluded from measured request latency. Timing used
Python's monotonic `perf_counter`, and the workload reached the backend through HTTP rather than
calling services directly. The complete 55-scenario run finished in 339.178 seconds, with every
correctness assertion passing.

Percentiles use Type-7 linear interpolation. All p99 values below are descriptive only: three
samples cannot estimate a statistically reliable p99. The non-monotonic result between some note
counts, such as 400 and 500 notes, demonstrates why these smoke measurements should not be treated
as stable regression thresholds. Use the 100-sample extended mode on a dedicated runner before
setting a performance budget.

## Test environment

| Component                      | Verified value                                                      |
| ------------------------------ | ------------------------------------------------------------------- |
| RelayNote                      | 0.6.0                                                               |
| Python                         | 3.12.16                                                             |
| PostgreSQL                     | 16.16                                                               |
| Alembic schema                 | `20261120_0003`                                                     |
| API topology                   | One Uvicorn worker                                                  |
| Transport                      | HTTP on the internal Docker network, without TLS or a reverse proxy |
| Container CPU visibility       | 4 CPUs, no explicit cgroup quota                                    |
| Container memory visibility    | Approximately 4 GiB                                                 |
| Host                           | Intel Core i5-6267U, 8 GiB RAM, Docker Desktop on macOS             |
| PostgreSQL durability settings | `fsync=on`, `synchronous_commit=on`, full-page writes enabled       |

PostgreSQL used a Docker named volume. This exercises database durability settings but does not
represent a production SSD, managed database, replica topology, or network-attached storage.
`pg_stat_statements` supplied aggregate statement counts and execution time; the reports contain no
SQL text, credentials, bearer tokens, passwords, note identifiers, or note content.

## Bootstrap measurements

| Snapshot   |  p50 ms |  p95 ms | p99 ms* | Response bytes |  Notes/s |
| ---------- | ------: | ------: | ------: | -------------: | -------: |
| 10 notes   |  33.486 |  34.173 |  34.234 |         23,634 |   307.82 |
| 100 notes  |  46.484 |  53.772 |  54.420 |        236,125 | 2,088.66 |
| 400 notes  | 221.493 | 508.737 | 534.270 |        944,725 | 1,230.96 |
| 500 notes  |  93.541 | 104.035 | 104.968 |      1,180,925 | 4,939.54 |
| Near 5 MiB | 234.060 | 256.971 | 259.007 |      5,009,074 |   188.69 |

The supported 500-note snapshot and the near-5-MiB snapshot both succeeded. The 501-note and
over-5-MiB cases returned the documented `413 bootstrap_too_large` response. Bootstrap issued six
measured database statements per request. Client JSON decoding for the near-limit response had a
36.313 ms p50; server serialization remained included in HTTP latency rather than being profiled
independently.

## Incremental pull and hydration

| Scenario                           |    p50 ms |    p95 ms |   p99 ms* | HTTP requests/sample | DB statements/sample |
| ---------------------------------- | --------: | --------: | --------: | -------------------: | -------------------: |
| Metadata-only, 1 change            |    20.569 |    27.104 |    27.684 |                    1 |                    5 |
| Metadata-only, 10 changes          |    85.308 |    91.550 |    92.105 |                    1 |                    5 |
| Metadata-only, 50 changes          |    29.717 |    40.317 |    41.259 |                    1 |                    5 |
| Metadata-only, 100 changes         |    36.191 |    44.898 |    45.672 |                    1 |                    5 |
| Full reconciliation, 100 changes   | 3,219.267 | 5,172.212 | 5,345.807 |                  101 |                  405 |
| 100 changes paginated 10 at a time |   267.710 |   409.991 |   422.638 |                   10 |                   50 |

The pull log contains metadata only. Full reconciliation therefore performed one pull followed by
100 current-state note GETs. It required 101 HTTP requests, had an 88.95x p50 latency ratio versus
the 100-change metadata-only pull, and increased measured database work from 5 to 405 statements
per sample. Hydrated bodies were treated as current note state, never as historical event content.

This N+1 fan-out is the clearest read-path optimization opportunity. A future batch current-state
hydration endpoint could reduce network and authentication overhead while preserving the existing
metadata-only event contract.

## Push measurements

| Workload    |    p50 ms |    p95 ms |   p99 ms* | Requests/s | Outcomes/s | New applies/s |
| ----------- | --------: | --------: | --------: | ---------: | ---------: | ------------: |
| Create 1    |   108.909 |   159.811 |   164.336 |       9.81 |       9.81 |          9.81 |
| Create 10   |   413.006 |   435.606 |   437.615 |       2.61 |      26.11 |         26.11 |
| Create 25   |   601.134 | 1,311.136 | 1,374.248 |       1.18 |      29.43 |         29.43 |
| Create 50   | 2,016.791 | 2,683.197 | 2,742.433 |       0.45 |      22.34 |         22.34 |
| Update 50   | 1,870.364 | 2,830.128 | 2,915.440 |       0.47 |      23.53 |         23.53 |
| Replay 50   | 1,094.321 | 1,226.130 | 1,237.846 |       1.08 |      53.88 |          0.00 |
| Conflict 50 |   646.104 | 1,517.934 | 1,595.430 |       1.06 |      53.03 |          0.00 |
| Mixed 50    | 2,210.430 | 2,308.589 | 2,317.314 |       0.48 |      23.89 |         18.16 |

A 50-create batch had 18.52x the p50 latency of a one-operation batch. Across the three measured
50-create samples, the backend issued 300 user write-lock statements. This reflects the documented
partial-success contract: every push operation has its own atomic transaction and terminal
idempotency record, so a request with 50 operations is not one database transaction.

All replay outcomes were durable replays and allocated no second mutation or sequence. All stale
conflict outcomes remained explicit and allocated no sequence. The measurements distinguish those
expected business results from infrastructure failures.

## Same-user lock contention

User-lock time is aggregate `pg_stat_statements` execution time across three measured cohorts. It
can include row-lock waiting but does not isolate connection-pool acquisition or every source of
queueing.

| Devices | Account layout    |  p50 ms |    p95 ms |   p99 ms* | Updates/s | User-lock execution ms |
| ------: | ----------------- | ------: | --------: | --------: | --------: | ---------------------: |
|       1 | Same user         | 147.584 |   226.258 |   233.251 |     10.05 |                  0.584 |
|       1 | Independent users | 307.365 |   377.063 |   383.259 |      6.09 |                  0.612 |
|       2 | Same user         | 153.983 |   178.720 |   180.919 |     19.67 |                108.182 |
|       2 | Independent users | 126.036 |   191.851 |   197.702 |     21.22 |                  1.159 |
|       4 | Same user         | 252.052 |   282.943 |   285.688 |     23.60 |                922.318 |
|       4 | Independent users | 364.755 |   383.009 |   384.632 |     19.04 |                  4.530 |
|       8 | Same user         | 941.496 | 1,061.183 | 1,071.822 |     13.75 |              9,401.103 |
|       8 | Independent users | 600.681 |   635.702 |   638.815 |     21.24 |                 42.480 |

At eight devices, shared-user lock execution time was 221.3x the independent-user result, while
throughput fell from 21.24 to 13.75 updates/s. The user row is an intentional ordering barrier that
keeps per-user sequences gapless and commit ordered. These results justify monitoring that lock,
not removing it without an equally strong ordering design.

Same-note races still produced exactly one winning versioned update. Eight concurrent submissions
of the same operation ID produced one mutation and seven replayed results, with no duplicate
sequence allocation.

## Failure and correctness results

- A 25 ms artificial client delay produced a 108.528 ms end-to-end p50 while the separately timed
  server request had an 82.623 ms p50. The artificial delay was not presented as database time.
- Lost-push-response recovery had a 164.717 ms p50. Every retry returned the stored result without
  creating another mutation or change sequence.
- Recovery from an injected local pull-commit failure had an 89.262 ms p50. The client cursor did
  not advance until the corresponding local state committed.
- All 55 benchmark scenarios passed their correctness assertions. No duplicate applied operation
  IDs, missing acknowledged changes, silent overwrites, sequence gaps, or cross-user exposure were
  detected.

## Conclusions and limitations

The three strongest measured bottlenecks are current-state hydration fan-out, intentional
same-user row-lock serialization, and per-operation transactions inside large push batches. They
are supported by measured request, statement, latency, and lock data rather than architectural
speculation.

This baseline remains limited to one local Docker Desktop host, one API worker, three measured
samples, and an internal network without TLS, a reverse proxy, or internet latency. Docker Desktop
storage, host thermals, background processes, framework serialization, and client JSON decoding
all affect results. `pg_stat_statements` adds overhead and provides aggregate SQL data rather than a
complete profiler. No extended 100-sample run was performed, and no production-scale performance
claim should be made from this smoke baseline.

\* p99 is descriptive because each scenario has only three measured samples.
