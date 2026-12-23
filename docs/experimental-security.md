# Private experiment security review

The initial local design exposes one loopback listener with mandatory client
certificates. JWT authentication controls application access and record
ownership behind that listener. Registration is disabled by the API. Only an
operator with the maintenance credentials can add a synthetic account.
The protected gateway also limits login requests. Rate limiting is keyed to the
network peer, so several users sharing a forwarder can share its limit.

The API and gateway run non-root, with all Linux capabilities dropped,
no-new-privileges, read-only roots, resource limits, and bounded logs. The
API reads the independent generation ledger through a directory mount so
atomic updates are visible. PostgreSQL and the API publish zero host ports.
The Docker administrator, gateway host, TLS issuer and ledger operator are
trusted. Persistent browser storage, local exports and device keys remain
sensitive even in a synthetic-data environment.

## Disposition of the original Debian advisories

The original package versions and vendor prerequisites are listed in the
[per-advisory triage](container-triage.md). Debian's December 17 tracker lists
`3.5.10-1~deb13u1` as fixing both OpenSSL advisories. The API build pins that
revision for all three binaries. Trixie has no fixed build listed for the
other 11 of the original findings.

| Advisory | Installed source or binary set | Current disposition and residual exposure |
| --- | --- | --- |
| CVE-2025-69720 | ncurses libraries, base and utilities at `6.5+20250216-2` | No Trixie fix listed. `infocmp` is present. API requests have no terminal parser. Restrict shell access. Residual affected package requires owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2025-69720) |
| CVE-2026-107494 | OpenSSL libraries, CLI and legacy provider at `3.5.10-1~deb13u1` | Vendor fix pinned. API HTTP runs over TCP. Edge TLS has its own scan. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-107494) |
| CVE-2026-124709 | Same OpenSSL packages and version | Vendor fix pinned for the OpenSSL QUIC-server issue. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-124709) |
| CVE-2026-119373 | `libsqlite3-0` at `3.46.1-7+deb13u2` | No Trixie fix listed. Untrusted FTS5 index values have no API path. PostgreSQL is required by configuration. Residual library requires owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-119373) |
| CVE-2026-119374 | Same SQLite library | No Trixie fix listed. A corrupted FTS5 index is the relevant input. No SQLite import path. Residual library requires owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-119374) |
| CVE-2026-119379 | Same SQLite library | No Trixie fix listed. JSON synchronization has no SQLite changeset consumer. Residual library requires owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-119379) |
| CVE-2026-16742 | `libsystemd0` and `libudev1` at `257.13-1~deb13u1` | No Trixie fix listed. `systemd-homed` is absent. Host exposure needs its own review. Residual packages require owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-16742) |
| CVE-2026-54369 | `libacl1` at `2.3.2-2+b1` | No Trixie fix listed. The API neither executes privileged ACL edits nor passes untrusted paths to ACL utilities. Residual library requires owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-54369) |
| CVE-2026-76642 | util-linux packages at the versions in [triage](container-triage.md#debian-13-high-matches) | No Trixie fix listed. `mount` is absent and mounting capabilities are dropped. Residual packages require owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-76642) |
| CVE-2026-78408 | Same util-linux set | No Trixie fix listed. `nsenter` remains present. The runtime is non-root and does not administer cgroups. Residual packages require owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-78408) |
| CVE-2026-78409 | Same util-linux set | No Trixie fix listed. The image lacks the optional mount tool and has no authorized mount entries. Residual packages require owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-78409) |
| CVE-2026-78410 | Same util-linux set | No Trixie fix listed. The API cannot elevate and uses no writable host mount. Residual packages require owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-78410) |
| CVE-2026-9538 | `perl-base` at `5.40.1-6+deb13u1` | No Trixie fix listed. The affected Archive::Tar module is absent from the API path. Residual package requires owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-9538) |

Use the final scan to review any additional advisories on the API, gateway and
database images. Keep a review record with the image digest, deployment constraints,
reviewer, and rescan date. A credible exposed High or Critical path, or an
unverified isolation boundary, blocks external deployment.

## External tester approvals

- Approve the exact host and spending limit, named testers, device enrollment,
  access window, and synthetic-data-only scope.
- Review current unfiltered image scans, remediate exposed findings, and explicitly
  record any residual risk decision. Rerun scans if a digest changes.
- Verify externally that the authorized route works and that unauthorized devices
  and direct connections to the origin and PostgreSQL are refused.
- Rehearse a controlled restore on the target host and independent ledger
  storage, with operators responsible for sealing, reopening, and teardown.
- Approve a feature-branch integration and run hosted checks on the reviewed SHA.
  GitHub `main` is one README-only commit ahead of the local baseline. A read-only
  three-way preview combined it with the local README changes without a conflict.
  After owner approval, apply the reviewed worktree changes on a feature branch
  based on current `main`, review the complete diff, and run the required CI matrix.

A matching witness and ledger after an uncontrolled restore cannot prove the
database history did not rewind. This design depends on the operator-controlled
seal-and-rotate procedure and ledger storage with independent rollback protection.
Mobile trust, private-provider ACLs, external origin bypass probes and hosted CI
for these changes require verification.

## New findings from the December 17 scan

The first Phase 4B-2A API scan found four additional High advisory IDs. Two have
Trixie fixes pinned in the runtime build. The installed versions below describe
that first scan. Review the final scan before approving a digest.

| Advisory | Package and initial version | Disposition |
| --- | --- | --- |
| CVE-2026-136270 | `libc6` and `libc-bin`, `2.41-12+deb13u5` | Vendor security update pinned to `2.41-12+deb13u6`. The relevant local privileged process path is further constrained by no-new-privileges. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-136270) |
| CVE-2026-150246 | `login.defs` and `passwd`, `1:4.17.4-2` | Vendor update pinned to `1:4.17.5-0+deb13u1`. The API invokes no privileged account-management utilities. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-150246) |
| CVE-2026-119586 | `libsqlite3-0`, `3.46.1-7+deb13u2` | No Trixie fix listed. The issue affects SQLite shell recovery of an untrusted database. Keep the shell and database-file ingestion out of the runtime. Residual library finding requires owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-119586) |
| CVE-2026-91094 | `dpkg`, `1.22.22` | No Trixie fix listed. The affected source-package unpacking workflow is absent from the API. Retain the read-only runtime and prohibit untrusted package processing. Residual package finding requires owner disposition. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-91094) |

The first Nginx 1.30.9 scan identified CVE-2026-140044 and CVE-2026-38754
in Alpine BusyBox, `busybox-binsh`, and `ssl_client` at `1.37.0-r31`.
The gateway now pins `1.37.0-r35`, above the fixed releases reported by Trivy.
Only a fixed container-local liveness check invokes a BusyBox client.
The frontend lockfile updates the development-only `cross-spawn` and
`minimatch` trees flagged by npm audit. Those packages are absent from
the final static asset image.

### Phase 4B-2A browser scope

Installed Chrome is the initial browser scope. Its uninterrupted local run
passed 20/20 with zero retries, including ten cases using FastAPI and PostgreSQL.
The Chrome run exercised the pagination correction, offline editing, idempotent
replay, conflicts, and IndexedDB generation recovery. The combined Linux run
was stopped after Firefox timeouts. The focused live restore scenario also
timed out in both Firefox and WebKit. Exclude both engines until their live
workflows pass. Mobile browser and device certificate enrollment need
separate verification even for browsers with a passing desktop run.

### Phase 4B-2A disposable PostgreSQL image

The pinned PostgreSQL 16.16 lab image is Alpine 3.24.4. Trivy reports
18 High OS package matches across 12 IDs in OpenSSL, libxml2, Kerberos libraries
and BusyBox. It also reports 30 High and one Critical Go standard library
matches on the bundled `/usr/local/bin/gosu`. The Critical match is
CVE-2025-68121 on Go 1.24.6. `gosu` drops privileges at PostgreSQL container
startup and exposes no application listener. Treat the scanner result as an
open finding on the packaged binary. PostgreSQL is reachable only on the
internal database network, and the lab probe uses password authentication.
There is no PostgreSQL or `gosu` exposure to untrusted networks in the local
configuration.

The updated official image pull hit a registry TLS timeout during Phase 4B-2A.
The detailed machine-readable scan and image IDs are kept outside the tracked release tree.
[Go vulnerability record](https://pkg.go.dev/vuln/GO-2026-4337)

### Phase 4B-2A image scans

The unfiltered Trivy 0.76.2 scans used database schema 2, updated
December 17, 2026 at 19:10:02 UTC. Counts are package matches.

| Linux amd64 image | Image manifest or pinned index | Critical | High |
| --- | --- | ---: | ---: |
| API | `sha256:fbe844dc1ba63d6bf33958107955938d5fbb45abaa85ade1501e98ba78425fa0` | 0 | 45 across 13 IDs |
| Nginx gateway | `sha256:f70a493aebb1dad00b85d0dab6eec02bbdb886128892aff24cab143f86e4ca11` | 0 | 0 |
| PostgreSQL | `sha256:1d5b02d3a9941fbd52437db4107f8c52d6297dac553ca1e5c299ebb3756b4857` | 1 | 48 across 42 IDs |

The final API report contains no Python package findings. The OpenSSL,
glibc, and shadow findings covered by the pinned updates are absent.
The gateway BusyBox findings are absent after its update. Two newly
reported API IDs replace the two OpenSSL IDs in the original 13-advisory
set. The current API findings are the 11 unresolved originals plus the
SQLite shell and dpkg findings above. The pinned local PostgreSQL image
remains an external-deployment gate. Full JSON and digest records are in
the ignored `frontend/artifacts/reports/phase4b0/` directory under
`phase4b2-trivy-*`.

## Phase 4B-2B database qualification

The original Linux amd64 image and the newer official
`16.16-alpine3.25@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93`
both ship `gosu` 1.20 built with Go 1.24.6. The two extracted binaries have
identical SHA-256 hashes, beginning `b1892636c281590f`. The Critical Trivy
match is CVE-2025-68121, which concerns Go TLS session resumption after
changes to certificate authorities. `go tool nm` on the shipped executable
found the program's symbols and zero `crypto/tls` symbols. The upstream
program resolves a local user and switches credentials before executing its
command. This supports an assessment that the affected TLS function has no
execution path in the inspected helper. Upstream limits its security updates
to code paths that actually apply. It continues to ship the old Go version
in these two images, so neither clears the version-based finding by itself.
[Go vulnerability record](https://pkg.go.dev/vuln/GO-2026-4337)
· [gosu source](https://github.com/tianon/gosu/blob/1.20/main.go)
· [Upstream security policy](https://github.com/tianon/gosu/blob/1.20/SECURITY.md)

The experimental derivative uses the original pinned official PostgreSQL 16.16
base and entrypoint. It starts as the built-in `postgres` user with no
privilege-escalation path configured and removes `gosu` from its final merged
filesystem. The entrypoint's root-only switch is bypassed. The previous base
layer can still contain the helper, so distribute only the tested derivative
under the approved configuration. Pins also update BusyBox, OpenSSL, libxml2,
and Kerberos libraries on the same Alpine release. The initial qualification
targets Linux amd64. Other architectures require a build and scan with the
same security floor.

Private access remains gated on explicit owner approval of the host, tester
identities and devices, private port grant, certificate enrollment and
revocation plan, remaining findings, and the limited synthetic-data test.
Require the negative access probes and live iPhone workflow before calling
mobile access verified. The loopback forwarder proves the expected TLS
boundary locally. Tailnet policy and mobile enrollment remain unverified.

The unfiltered Trivy 0.76.2 scan of the Linux amd64 database derivative
reports zero Critical and zero High matches. The scanned configuration ID
is `sha256:83675a4709c2fbecac19b8df97ba7140c5641ecf366f4d974f29b5c563b07912`.
Trivy used database schema 2, updated December 17, 2026 at 19:10 UTC.
The original digest reported one Critical and 48 High package matches.
The new build uses Alpine fixes for the previously flagged BusyBox,
OpenSSL, libxml2 and Kerberos packages as well as removing the Go helper.
The archive, database metadata and reports are identified by their
`phase4b2b-*` audit filenames outside the tracked release tree.

The API's remaining High findings are the 11 unresolved original Debian
advisories plus the SQLite shell and dpkg findings listed above. Each still
requires explicit disposition for the API digest before the approved
device experiment. The database result alone does not qualify the
external routing boundary, mobile workflow, or production staging.

| Phase 4B-2B Linux amd64 image | Scanned manifest or index | Critical matches | High matches |
| --- | --- | ---: | ---: |
| PostgreSQL derivative | `sha256:c3940661cdcf457788ea3343891a7af07680e231f7d922f1e81e81866a7d1126` | 0 | 0 |
| Nginx gateway | `sha256:365cf7175bad50faeb3cba49f0eb0e3387428704feaa4276f8568811f5ce207e` | 0 | 0 |
| API | `sha256:8dfd4a02f2a4301484580dece5933d7429952e2f5361a26890b223a828be46bf` | 0 | 45 across 13 IDs |

The replacement passed the isolated PostgreSQL restore drill and all 128
backend tests. The drill used `pg_dump` and `pg_restore`, rejected privileged
actions by the runtime role, preserved the pre-backup receipt, and denied
old-generation push and pull after sequence and note-version reuse.
Out-of-band restores that leave the external ledger and witness matching
remain outside this guarantee.

### Local access and browser qualification

The exact scanned images were exercised after recovering Docker Desktop.
A raw TCP relay on loopback preserved certificate enforcement and hostname
verification, rejected spoofed identity headers, and reached the authenticated
application boundary. The Mac LAN IPv4 probe refused the connection.
Docker inspection confirmed that the API and database published no ports
and the database mounted only its data volume. The gateway rejected
unguarded traffic and RelayNote denied account registration.

Readiness returned 503 with a missing or malformed ledger, a sealed ledger,
or an active generation that disagreed with the database witness. An
induced database outage returned 503 and recovered after reconnecting.
A full stop and resume restored HTTPS with the same ledger hash. The scoped
test data and credentials were removed.

The first complete Phase 4B-2B installed-Chrome run passed 18 of 20 cases
with zero retries. A lost-response conflict-resolution assertion failed and
the pinned-pagination case timed out. Both passed in focused runs. Another
full attempt stopped during setup before executing a case. The final serial
run also passed 18 of 20 with zero retries. Pinned pagination and lost-response
replay passed in that run. The Conflict History clipboard/export workflow
failed in a Playwright API step, and stale-history reload timed out in a
Playwright API step. The privacy-safe report does not identify a cause for
either failure. The Phase 4B-2A baseline passed 20 of 20. Require a clean full
run on the current worktree before enabling external devices. The focused Ubuntu
Playwright run reached the isolated API readiness endpoint and ran stale-history
recovery in Firefox and WebKit. Each engine timed out in its single case with
zero retries. Neither full Linux suite was run in this phase. Safari and the
physical iPhone workflow remain unverified.

## Phase 4B-2C private-access decision

See the [API image risk review](api-experiment-risk.md) for per-advisory
package, component and runtime evidence. The qualified browser matrix,
owner disposition of residual risks, and approved physical-device isolation
checks are required before exposing even the disposable private experiment.
