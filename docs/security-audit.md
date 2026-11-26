# Security audit

Phase 4A reviewed the checked-in API, browser client, PostgreSQL schema and transaction paths,
Docker, and CI configuration. The findings below apply to the repository and proposed hosting
boundary. Severity considers impact and likely exposure on a public service. No critical
application finding was confirmed in this review.

## Risk register

| Severity | Evidence and impact | Disposition |
| --- | --- | --- |
| Critical | An intermediate image bundled pip 26.2's affected certifi trust store. GHSA-6q48-6c7w-9gw2 lists compromised intermediate CA keys. This matters to TLS clients that load that store. RelayNote serves requests without invoking pip. | Removed pip from the deployable runtime and moved build and CI to pip 26.3, which vendors certifi 2026.10.23. Keep runtime and build-tool inventories separate. [Certifi advisory](https://github.com/advisories/GHSA-6q48-6c7w-9gw2) · [pip vendor manifest](https://github.com/pypa/pip/blob/26.3/src/pip/_vendor/vendor.txt) |
| High | Login and registration are publicly callable at the API layer. Each legitimate-format attempt can consume an Argon2 verification or hash and a worker. Large batches and large workspaces add authenticated resource pressure. No account, IP, connection, or storage quota is enforced. | Public blocker. Configure a trusted edge with request deadlines, connection and rate limits before Argon2, and separate per-account limits for login. Limit signups with an invite or allowlist for private staging. Set owner and global API quotas and test 429 handling before public launch. |
| High | A disabled or incorrectly scoped TLS boundary, a shared CI/staging signing key, or exposing the Compose DB administrator would put credentials and note bodies at risk. Development Compose creates the PostgreSQL administrator and uses it for the API and migrations. | Staging blocker. Configure HTTPS, private DB connectivity with certificate verification, separate environment credentials, and a DML-only runtime role and migration owner. Bind the origin to ingress and verify trusted proxy settings. Local Compose now publishes the API on loopback. |
| High | A point-in-time database rewind can invalidate durable browser cursors, note versions and deduplication records. The client deliberately rejects a backwards bootstrap. Loss of a deduplication record can change the effect of an old retry. | Public blocker. Rehearse restore and client recovery in staging. Define a restore generation or an equivalent explicit recovery protocol before allowing automatic reconnect after a rewind. [Recovery runbook](production-readiness.md) |
| High | The selected image has 49 High Debian package matches across 13 advisories. The Phase 4A-3 vendor review found all 13 still affected with no fixed trixie release listed. | Open until the owner reviews residual risk for the selected digest. Keep the origin on TCP, use non-root with no added capabilities or privilege escalation, and refresh the base when vendor fixes land. [Container triage and scan comparison](container-triage.md) |
| Medium | JavaScript on the frontend origin can read the bearer token in `sessionStorage` and the IndexedDB workspace. UI ownership keys are local partitioning, and trust in the server comes from its signed token validation. | Keep the app on a dedicated origin, enforce a tested CSP, and serve only first-party assets. Review shortening token lifetime and adding server revocation. A switch to cookie or refresh-token sessions requires a CSRF, rotation, and offline migration plan. |
| Medium | Logout clears the active tab session. Copied bearer tokens remain valid until expiry, or until the account/key is invalidated. Other tabs have independent sessions. Registration returns 409 for an existing normalized email. | Document the current contract. Keep registration restricted in staging. Review enumeration resistance and account recovery together before a public authentication migration. |
| Medium | Notes, tombstones, change metadata and idempotency rows are retained indefinitely. An operation fingerprint is SHA-256 of the normalized payload, and low-entropy text can be guessed with access to those fingerprints. | Limit storage and backup access. Define retention for tombstones, change rows, operation outcomes and backups. Establish a retry horizon and cursor expiry behavior before any deletion job. Protect archived material at rest. |
| Medium | Conflict exports contain selected note text as plaintext JSON. IndexedDB can retain user-owned drafts and archive data after sign-out, and browser eviction or private session teardown can remove it. | Keep explicit user actions and plaintext warnings. Use a separate OS/browser profile on shared devices. Define account deletion and local workspace wipe semantics and explain backup retention to users. [Conflict recovery](conflict-recovery.md) |
| Medium | API validation copied library messages and extra-field names. Driver exceptions and settings-validation diagnostics could contain note text or connection credentials. Personalized responses lacked an explicit cache directive. | Fixed with redacted validation fields and messages, redacted database error logging, settings input hiding, and a `no-store` policy. Regression tests inject synthetic sensitive values and assert absence in responses and logs. |
| Medium | The API previously had schema-level limits only. JSON and form parsing could consume an arbitrarily large request body before field validation. | Fixed transport bounds of 16 KiB for auth, 64 MiB for push and 2 MiB elsewhere. Also cap body upload time, parallel requests and aggregate workload at the edge. This is especially important for push, which accepts up to 50 maximum-size notes. |
| Medium | The original test lock used pytest 8.4.2, affected by CVE-2025-71176 in Unix temporary-directory handling. | Updated the Linux test lock to 9.0.3. The legacy Python 3.9 development extra still uses pytest 8 because pytest 9 requires a newer Python. Use the locked Python 3.12 environment for CI and shared hosts. [Upstream fix](https://docs.pytest.org/en/stable/changelog.html#pytest-9-0-3-2026-04-07) |
| Medium | The first runtime scan found six advisories against base-image pip 25.0.1 and flagged an available fix for Debian Zstandard. The current build tool still vendors setuptools 70.3.0, which carries known advisories. | Pin the Debian security build of `libzstd1`. Use isolated build jobs and track replacement of the remaining installer-side vendored dependency. [pip release](https://pypi.org/project/pip/26.3/) · [Debian security advisory](https://security-tracker.debian.org/tracker/CVE-2026-124851) |
| Low | Interactive API docs were always enabled, and the health endpoint reported process liveness independently of PostgreSQL. | Production docs now default to disabled. `/ready` checks PostgreSQL separately from `/health` and emits only a fixed status. Alert on readiness failures and keep the probe off the public app route where the platform permits. |

## Controls reviewed

- **JWT and passwords.** `app/core/security.py` issues HS256 access tokens with UUID subjects,
  issuer, audience, issue and expiration timestamps and `jti`. Decode pins the algorithm and
  validates the signature, issuer, audience, timestamps and access type. `get_current_user`
  verifies the owner row on every authenticated request. Passwords use pwdlib's recommended
  Argon2id hashing and a dummy hash for unknown-email login. Login gives one generic 401 for
  unknown accounts and bad passwords. Default lifetime is 30 minutes. Rotating the current
  signing key invalidates all outstanding tokens immediately.
- **Ownership, SQL and transactions.** Services take the authenticated owner ID. CRUD and
  sync reads use owner predicates and ORM-bound input. Push collisions conceal another owner's
  note contents and version. The schema uses foreign keys and per-owner idempotency. Per-user
  locking serializes mutations, and each push operation commits its mutation, change and
  deduplication outcome together. Review runtime grants for reads, inserts, updates and row
  locks. The application owns no PostgreSQL row-level security policy. Connections are cleaned
  up after requests and use pool pre-ping. Set connection, statement and lock deadlines for the
  deployment and size all worker pools within the managed database connection budget. Benchmark
  bootstrap scans and same-user contention before selecting limits.
- **Errors and logging.** SQLAlchemy hides bound parameters. The API handles SQLAlchemy
  errors with a static 500 body and class-only log. Settings validation omits input values in
  its default error text. This protects the normal handlers; configure provider and APM
  logging independently. Disable body, authorization header, SQL parameter, query string and
  session-replay capture. Keep request method, route template, status, latency and request ID.
  Restrict diagnostic and backup access and retention.
- **Browser and edge.** Notes render as React text and form values. The reviewed client has no
  HTML injection sink for note bodies. The browser clears expired sessions and the app aborts
  stale workspace work on logout/switch. API responses send `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`.
  The same-origin design requires no CORS middleware. Keep cross-origin API access closed.
  The deployment edge owns TLS, HSTS, static-site CSP and trusted forwarding. Treat Vite
  variables as public metadata. [Deployment architecture](deployment-architecture.md)

## Dependency and image verification

The final runtime scan found zero Critical and zero Python package findings. The deployed
runtime has no importable pip. Build and CI still use the pinned installer. Scanner results
reflect the vulnerability feeds available during verification. Refresh the pinned Debian image,
Python locks and npm lock when relevant advisories or dependencies change, and re-run the
matrix and scans. [CI commands and measured results](ci-verification.md)
