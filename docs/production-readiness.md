# Production readiness and operations

This is a private staging and release runbook. See the [security risk register](security-audit.md)
and [deployment architecture](deployment-architecture.md). Current evidence is recorded in the
[release gate](release-gate.md).

## Release gates

| Stage | Required evidence |
| --- | --- |
| Private staging | Hosted `RelayNote required checks` green for the release SHA. Resolve blocking image findings or record justified owner acceptance for that digest. Verify separate runtime and migration roles, environment secrets, private HTTPS ingress, same-origin routing, redacted monitoring, and a staging backup and restore drill. Rehearse the generation cutover, replica draining and stale-client handling before admitting recovered traffic. [Phase 4B-0 preparation](staging-preparation.md) |
| Public signup | Enforce and exercise auth, registration, API, owner storage and connection quotas. Verify native Safari, accessibility, redacted telemetry and incident procedures. Test client recovery from database rewind and publish account deletion and retention behavior. Define ownership for patching, alerts, backups and restore. |
| Every deployment | Scan current dependencies and image, verify restore point and compatibility of old/new app builds, run a single migration job, wait for readiness, and smoke-test registration/login, bootstrap, offline push, pull, and replay using synthetic accounts. Validate TLS, CSP, caching and quota behavior at the actual ingress. |

## Phase 4A-2 security dispositions

| Finding | Current disposition | Release impact |
| --- | --- | --- |
| Sensitive errors, caching, shipped pip | Fixed with tests or image inspection. | Keep regression and image checks. |
| Privileged container paths | Local verification uses non-root, no capabilities, no-new-privileges and an image without the optional mount commands. | Confirm the same runtime controls in private staging before any traffic. |
| Unfixed runtime advisories | Documented prerequisites and mitigations for each advisory. No residual High finding has been accepted. [Container triage](container-triage.md) | Staging requires an owner decision on the exact digest and a rescan date. A reachable High finding requires remediation before promotion. |
| Credentials and source transfer | CI credentials are generated for each isolated database. Application and deployment credentials stay in environment-specific secret stores. | Review redacted history scans and configure separate runtime, migration and signing credentials before source transfer or staging, as applicable. |
| Ingress and access | Local readiness only. Provider TLS, ingress allowlist, trusted forwarding and redacted monitoring are pending. | Staging needs private access and tested readiness plus alerting. |
| Login and registration abuse | Body size is bounded. Login and registration still require tested account, IP and connection limits. | Keep staging behind a private ingress and restrict signup. Public signup remains blocked until limits and 429 behavior are tested. |
| Database privileges | Reference migration and runtime roles with explicit grants are available in [ops/postgres](../ops/postgres). The disposable staging drill exercises both connections. | Verify the provider's actual grants, network rules and secret separation before any staging traffic. |
| Rewind and browser recovery | The local generation fence rejects reused cursor and version numbers after a controlled restore. Acknowledged writes can still be absent from the recovered database. [Restore drill and recovery proposal](staging-preparation.md#restore-behavior-and-recovery-gate) | Keep staging blocked. Verify the external ledger and recovery workflow on the target platform before staging. [Generation runbook](restore-generation.md) |

## Retention and deletion

- Define time windows and quotas for active notes, tombstones, change logs, operation outcomes,
  backup copies, metrics and auth security events. The current database deliberately has no
  history purge. Define an explicit maximum offline retry horizon before expiring operation
  results. Coordinate change and tombstone retention with the per-owner minimum valid cursor,
  and return the existing 410 rebootstrap response for expired history.
- Define verified account-deletion intake and reauthentication. Stop token issuance and revoke
  access, purge owner-owned rows and replica copies under an authorized procedure, audit
  completion with identifiers only, and document when backup copies expire. Test scoped
  cascading and concurrent requests in a disposable database. A restored backup must honor
  deletions recorded after it was taken before it sees traffic.
- Logout can keep browser-local recovery data. Define a separate deliberate workspace wipe
  with export and pending-edit warnings. Server deletion cannot erase another device's
  IndexedDB or an already downloaded plaintext export. Clearing site data, browser eviction,
  device loss and private-session teardown can remove unsynchronized local work.

## Backup and recovery

Enable managed backups and point-in-time recovery. Configure retention based on the selected
plan. Keep independent encrypted logical exports under a narrowly scoped backup identity.
Proposed targets are at most 24 hours of database data loss from the independent export and
four hours to restore access. Measure these in a rehearsal before adopting them as commitments.

Run dump and restore from a trusted maintenance host. Configure `relaynote_source` and
`relaynote_restore` as libpq services with restricted credential files and verified TLS.
Create an empty restore database on an isolated instance and open no app traffic to it.

```bash
umask 077
pg_dump --dbname='service=relaynote_source' --format=custom --file=relaynote.dump
pg_restore --list relaynote.dump
pg_restore --dbname='service=relaynote_restore' --no-owner --no-privileges \
  --exit-on-error --single-transaction relaynote.dump
```

Encrypt and move the dump to restricted backup storage, then remove the temporary local copy
according to the storage policy. Reapply the migration-owner and runtime grants on the
restore instance. Compare the Alembic revision, representative owner-scoped counts, note
versions, cursors, tombstones and operation outcomes. Exercise login, bootstrap, pull and
replay with synthetic restore fixtures. Record elapsed restore time and measured gaps.

The Phase 4A local PostgreSQL 16.16 rehearsal restored a custom-format dump into a
disposable database. The copied fixture retained its sequence, tombstone, two change
events, two operation outcomes, and Alembic head. Provider restore and client
reconciliation after a rewind still need a staging exercise.

**Application rollback** redeploys a known-good app and static artifact against a compatible
schema. Use expand/contract changes so an earlier artifact can remain compatible. A failed
migration requires checking the revision and what committed before retrying. Alembic
downgrades can drop columns and history. Treat destructive changes as forward fixes or
isolated restore exercises, with an explicit incident decision before reverting live data.

**Database rewind** can invalidate existing device cursors and prior acknowledgments. Pause
writes, preserve the original database and compare the candidate restore. Protect client
drafts and frozen operations before reconnecting. Keep the ingress closed until the client
recovery strategy can re-establish a generation or reconcile each affected workspace and
deduplication gap. A normal rebootstrap rejects backwards cursor movement. Replaying stale
queues or replacing workspaces wholesale can lose or duplicate edits.

## Outages and incident response

- An already-loaded authenticated client can keep editing in IndexedDB while the backend is
  down. Sync retries use frozen operation IDs. Leave queued work visible and report its
  unsynced status. A hard offline refresh depends on available app assets. The app has no
  service worker. An expired tab session needs online sign-in before reopening the workspace.
- Start investigations with status counters, request IDs, readiness probes, host/DB metrics,
  saturation and backup status. Leave note text, tokens, cookies and connection strings out
  of incident evidence. Alert on abnormal auth rates and 429s, sustained errors, pool and lock
  pressure, missing backups and quota breaches.
- For suspected credential exposure, restrict ingress, revoke or rotate affected credentials,
  preserve redacted evidence, and assess which sessions or data were affected. Rotate the JWT
  signing key to invalidate all bearer sessions if necessary. For verified data impact, use
  the approved communication process. Validate recovery before reopening writes.

## Private experimental deployment

Phase 4B-2A prepares a synthetic-data, single-replica experiment with a loopback
mTLS gateway and isolated PostgreSQL. Production staging and public signup
remain NO-GO. External tester access requires separate approval, exact-image
security review, private-route verification, and an operator rehearsal for
generation rotation and credential cleanup. [Experimental deployment](experimental-deployment.md)
· [Runbook](experimental-runbook.md) · [Security gates](experimental-security.md)

### Private device qualification

Phase 4B-2B prepares raw private TCP forwarding to the loopback mTLS gateway.
A local raw TCP probe checks the original TLS handshake without enabling a
tailnet route. Private device activation remains NO-GO pending a clean full
browser run and owner approval of the host, test devices, access window and
residual findings. The first approved session must verify real access denial,
certificate enrollment and revocation, and the current generation on both
the Mac and iPhone. Production staging continues to use its separate release
gates.
[Device acceptance](experimental-runbook.md#mac-and-iphone-acceptance-after-approval)
· [Database image qualification](experimental-security.md#phase-4b-2b-database-qualification)
