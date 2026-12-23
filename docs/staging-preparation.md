# Phase 4B-0 development and staging preparation

**Staging remains NO-GO.** This work used a local clone and isolated PostgreSQL.

This records the Phase 4B-0 baseline. Phase 4B-1 adds the controlled generation fence and
browser evidence export. [Current restore and upgrade runbook](restore-generation.md)

## Canonical development workspace

Use `~/Projects/relaynote-dev`. The existing development checkout retains its original history,
index, and local data. The audited release checkout remains a preservation copy. Bring forward
individual reviewed changes when needed, using fresh commits on the sanitized history.

The local `phase-4b-0-staging-preparation` branch started from
`a4c83dd1c9ca39262f753c75c11f17ca8a9d2956`, with tree
`c1c582bcacebf121f8122f60f15d175afd14b46d`. Its only parent is the sanitized foundation,
`906c4aba98cf814a390862b34ffaf98bcb1f0f40`. The release had six green hosted jobs, including
57 browser cases, 126 frontend tests and 116 PostgreSQL tests. [Audited run](https://github.com/manobhi-ram/relaynote/actions/runs/46167062435)

On November 28, 2026, GitHub's private `main` pointed to
`76b84624561bb2f1f4cfc5bdee2bad62ba6aef77`. GitHub reported one README-only descendant of
the audited commit. Chromium, Firefox and the aggregate check failed on that newer SHA.
Both engines passed 10 of 10 synthetic and 8 of 9 live cases. The same live assertion
failed in both engines, in the scenario that applies a local version with a fresh operation
UUID and recovers from a racing server edit. The reports do not establish the root cause.
The clone's `main` and `origin/main` record the current remote baseline, and the preparation
branch stays on the approved SHA for reproducible local work. [Newer main run](https://github.com/manobhi-ram/relaynote/actions/runs/46167651098)

For future changes, fetch from the private remote and review
`git log --oneline --left-right main...origin/main`. Once the target `main` commit is reviewed
and green, start a feature branch from it with `git switch -c feature/<name> origin/main`.
Review the source and run the changed test suites locally. Obtain approval for the exact branch
and commits before pushing, then open a PR to `main`. Review the PR diff and require the
aggregate check to be green on the commit GitHub will merge. Keep local data and raw
diagnostic artifacts outside the PR. Before creating new commits, check the effective
author and committer identities and set the approved GitHub no-reply address in this
clone's local Git configuration if needed.

The authenticated owner has repository admin access. GitHub returned HTTP 403 with a Pro
upgrade requirement for both classic branch protection and rulesets on this private
repository. Until an eligible private-repository plan is in place, apply the PR and check
requirements manually. After explicit approval on an eligible plan, require a PR and the
strict `RelayNote required checks` status from the GitHub Actions app (observed ID `15368`),
apply the rule to administrators, and block force pushes and deletion of `main`.
[Protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
· [Rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)

## PostgreSQL roles

Run `bash scripts/check-staging-db` from the clone to build the test image and start a pinned
PostgreSQL 16 instance on a disposable Docker network with no host listener. The script uses
synthetic credentials, a tmpfs data directory and three databases wholly contained in that
instance. The app and migration jobs use different authenticated connections. The third
database supports fixture DDL for the existing PostgreSQL regression suite.

On PostgreSQL 16.16, the migration login applied all three Alembic revisions and
`alembic check` found no drift in the migrated and restored databases. The runtime login
could register and authenticate, read and mutate notes through the API, bootstrap, pull,
and replay stored operations. PostgreSQL denied Alembic on the empty schema and all 11
SQL privilege probes, including table, temporary table, schema and role creation, table
alteration, physical deletion, truncation, restricted updates and migration-role assumption.

The reference SQL in [ops/postgres](../ops/postgres) is for a new dedicated RelayNote database.
After provider-specific review, the sequence is:

1. A database administrator creates the two logins using `create-roles.sql`, injects their
   credentials through the approved secret store, and runs `database-access.sql` in the
   dedicated application database. Keep the database owner or administrator credential away
   from application and migration processes.
2. Run `alembic upgrade head` and `alembic check` once through the migration connection.
   The migration role can create and own schema objects within `public`. Its role attributes
   grant no cluster-wide administrative privileges. Run `grant-runtime.sql` as that object
   owner after the upgrade.
3. At API startup supply only the runtime connection. It can read and insert the four
   application tables, increment the owner stream, and update the note mutation columns.
   It has no grant on the Alembic table. Review object ownership and exact grants with every
   schema change or restore. Explicitly restrict connections to any neighboring databases on
   a shared provider cluster. The lab grants apply within its two scoped databases.

The runtime login spans application rows. The API still enforces per-user ownership. Treat
the runtime credential and its reachable network as privileged data access. Before cutover,
repeat the privilege probes against the chosen provider and verify certificate validation,
role membership, role and public defaults, and separate secret delivery.

## Restore behavior and recovery gate

The local drill uses `pg_dump` and `pg_restore` to fork an isolated database at sequence 1.
The original timeline then acknowledges sequences 2 and 3. Under the deliberately rewound
timeline, exercise both an old durable cursor and an old pinned snapshot. See
[protocol and recovery notes](production-readiness.md#backup-and-recovery).

The current cursor is a per-user counter. It distinguishes a future number while the
restored stream is behind, but carries no history identity. Sequence numbers can catch up
after a restore with different events. The local database drill asserts this known gap.
The restored store had only sequence 1 and rejected both a cursor of 3 and a pinned bound of
3. After two different writes brought it to 3, an old device received an empty successful
page at 3 and missed both replacement events. Retrying a previously acknowledged operation
applied it again at 4 because its deduplication record was missing. An update based on the
discarded version 2 matched the replacement version 2 and applied at 5. The old cursor then
advanced through 5 without ever receiving the replacement events at 2 and 3.

The scripted HTTP and IndexedDB test covers a separate protection: when the backend reports
`409 future_cursor`, the browser keeps its acknowledged cursor, saved note projection and
offline edit, and does not fetch a replacement snapshot.

Keep app traffic closed after any rewind. Preserve the old primary or its most recent
recoverable transactions, isolate the restored database, verify its recovery point and
Alembic revision, and compare note, change and idempotency state using synthetic accounts.
Leave browser data and pending queues intact. A small numeric cursor or an empty pull is
insufficient evidence that it is safe to reopen traffic.

For a future release, carry an opaque recovery generation on both read and mutation
contracts. Maintain that generation in control state that survives a database rewind.
Under a write barrier, rotate it before opening the recovered service. Reject stale and
unsupported clients before applying any mutation or returning normal synchronization
results. Preserve the old client projection, pending operations, conflicts and original
IDs. Compare recovered and local state in an explicit reconciliation flow before entering
the new generation. A generation detects divergence; recovering acknowledged data requires
the lost transactions, a separately preserved authoritative ledger, or a verified local
copy. Exercise offline and upgraded clients, same-number cursor/version reuse, frozen
retries, active writers and a partially completed recovery before admitting traffic.

## Proposed private HTTPS staging

```mermaid
flowchart LR
    User[Allowlisted testers with MFA] -->|HTTPS| Gate[Identity-aware HTTPS access]
    Gate -->|Outbound-origin tunnel| Proxy[Same-origin proxy on one private VM]
    Proxy -->|Static routes| Static[Immutable Vite build]
    Proxy -->|API routes| API[Non-root FastAPI runtime]
    API -->|Private TLS and runtime login| DB[(Dedicated managed PostgreSQL)]
    Migration[One approved migration job] -->|Private TLS and migration login| DB
    DB --> Backup[Encrypted backups and isolated restore]
    API --> Observe[Redacted metrics and alerts]
```

Use synthetic accounts and note content, with staging signing and database secrets separate
from every other environment. A tunnel and identity allowlist cover the full hostname,
including assets and API routes. Restrict SSH and origin ingress, bind application listeners
locally, retain the API bearer header, and block normal self-registration at the proxy
after provisioning test accounts. Verify denied anonymous access, denied direct origin
access, expected TLS/CSP behavior and safe rollback. Use non-root containers with dropped
capabilities, no-new-privileges and no Docker socket or host data mounts.

Run private liveness and readiness probes. Alert on sustained errors, readiness failures,
latency, resource pressure and backup failures. Keep note content, raw identifiers, exports,
auth headers and passwords out of telemetry. Use daily encrypted backups and provider
point-in-time restore, rehearse restoring to an isolated DB and measure data loss and elapsed
time. An initial drill target is at most 24 hours of backup age and four hours to recover
access after validation. These are targets, and a successful logical restore alone is
insufficient to reopen sync traffic.

A single DigitalOcean Basic 2 GiB VM at **$12** plus a single-node managed PostgreSQL
configuration at **$15.15** gives an estimated **$27.15/month**. Costs assume one region,
light traffic and an existing domain. Cloudflare Access lists a free tier for a small tester
group. A 1 GiB VM would reduce the estimate to **$21.15/month** after memory and Argon2
concurrency testing. Extra backup storage, registry, DNS, monitoring costs and taxes are
excluded. Use the same-origin packaging and operations checklist in
[deployment architecture](deployment-architecture.md).
[VM prices](https://www.digitalocean.com/pricing/droplets) · [Database prices](https://www.digitalocean.com/pricing/managed-databases)
· [Access plans](https://www.cloudflare.com/sase/products/access/) · [Tunnel and private access](https://developers.cloudflare.com/use-cases/apis/internal-services/)

## Verification commands

```bash
bash scripts/check-staging-db
git fsck --strict --full
git diff --check

(
  cd frontend
  npm ci
  npm run typecheck
  npm run lint
  npm run format:check
  npm run test:coverage -- --maxWorkers=2
  npm run build
  npm audit --audit-level=high
)
```

Use separate local runs if the host cannot sustain browser and Docker workloads at once.
The PostgreSQL drill includes the complete regression suite, Ruff and migration checks.
The browser unit test uses scripted HTTP and IndexedDB, while the database restore uses real
PostgreSQL and the FastAPI request path. See the [CI runbook](ci-verification.md) for the
hosted browser evidence and reproduction.

The local drill completed with 116 PostgreSQL regression tests passed and 96% backend
coverage. The standalone frontend run had 127 tests passed and 84.56% line coverage.
TypeScript, ESLint, Prettier, the Vite build, Ruff, Alembic, and Git checks passed. One
existing editor acknowledgement test timed out in the concurrent frontend run and passed
in the standalone full run. The cause of that timeout is unconfirmed. Local logs and
security scan reports are under `frontend/artifacts/reports/phase4b0/`.

## Approval and release gates

1. Approve the exact development branch and reviewed commits before pushing or opening a PR.
   Diagnose the failing jobs on current `main` and require a full green run on any candidate.
2. Decide whether private branch protection warrants a GitHub plan upgrade. Approve the
   rule configuration separately before changing settings.
3. Approve a documented disposition for each residual image finding on the selected
   digest. A reachable blocking finding requires remediation. Record the conditions,
   owner and expiration for any accepted residual risk. [Advisory triage](container-triage.md)
4. Approve a recovery protocol and rehearsal covering stale clients before reopening a
   rewound instance. Verify role separation with provider credentials, private ingress,
   safe operational monitoring and backup/restore end to end.
5. Approve the exact resource budget and a private staging release separately. Keep
   public signup disabled.
