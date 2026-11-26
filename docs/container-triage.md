# Runtime container advisory triage

Reviewed November 25, 2026 for the Linux amd64 API image. Trivy groups a Debian source
advisory under each matching installed binary package. A match confirms package inventory.
Reachability below is assessed from the vendor prerequisites, runtime probes and RelayNote's
deployment paths. Each advisory remains in the unfiltered scan.

## Debian 13 High matches

The package sets below use the installed versions from the Phase 4A image. Debian's tracker
lists all 13 advisories as affected in trixie, with no trixie fixed version at review time.
The fixed versions shown for other distributions or Debian unstable are informational. Do
not install packages from unstable into the pinned runtime.

| Set | Installed binaries and versions |
| --- | --- |
| ncurses (4) | `libncursesw6`, `libtinfo6`, `ncurses-base`, `ncurses-bin` at `6.5+20250216-2` |
| OpenSSL (3) | `libssl3t64`, `openssl`, `openssl-provider-legacy` at `3.5.9-1~deb13u1` |
| SQLite (1) | `libsqlite3-0` at `3.46.1-7+deb13u2` |
| systemd (2) | `libsystemd0`, `libudev1` at `257.13-1~deb13u1` |
| ACL (1) | `libacl1` at `2.3.2-2+b1` |
| util-linux (9) | `bsdutils` at `1:2.41.5-0+deb13u1`, `login` at `1:4.16.0-2+really2.41.5-0+deb13u1`, `libblkid1`, `liblastlog2-2`, `libmount1`, `libsmartcols1`, `libuuid1`, `mount`, `util-linux` at `2.41.5-0+deb13u1` |
| Perl (1) | `perl-base` at `5.40.1-6+deb13u1` |

| Advisory and Debian source | Set | Vendor status and fixed version | Runtime evidence, mitigation and residual risk |
| --- | --- | --- | --- |
| [CVE-2025-69720](https://security-tracker.debian.org/tracker/CVE-2025-69720) `ncurses` | ncurses | Trixie affected. Debian unstable fixed `6.6+20260608-2`. | `infocmp` is installed. The API neither invokes it nor exposes terminal-description parsing. Restrict shell access and patch the base. Untrusted local invocations remain a risk. |
| [CVE-2026-107494](https://security-tracker.debian.org/tracker/CVE-2026-107494) `openssl` | OpenSSL | Trixie affected. Bookworm not affected. No fixed Debian 13 package listed. | Python uses OpenSSL 3.5.9. The vulnerable path is in QUIC frame handling. The image runs Uvicorn on TCP and serves no QUIC endpoint. Review the ingress separately if it offers HTTP/3. The library stays affected. |
| [CVE-2026-124709](https://security-tracker.debian.org/tracker/CVE-2026-124709) `openssl` | OpenSSL | Trixie affected. Bookworm not affected. No fixed Debian 13 package listed. | Vulnerability requires an OpenSSL QUIC server. Keep QUIC off the origin and patch OpenSSL when Debian ships a fix. The edge's TLS stack needs its own review. |
| [CVE-2026-119373](https://security-tracker.debian.org/tracker/CVE-2026-119373) `sqlite3` | SQLite | Trixie affected. Debian unstable fixed `3.54.1-2`. | Python can import SQLite. The affected path uses FTS5 prefix queries on attacker-controlled index values. Production settings reject SQLite and the notes API uses PostgreSQL. Do not add an untrusted SQLite import or indexing path. Local SQLite use remains affected. |
| [CVE-2026-119374](https://security-tracker.debian.org/tracker/CVE-2026-119374) `sqlite3` | SQLite | Trixie affected. Debian unstable fixed `3.54.1-2`. | The vendor describes processing a corrupted FTS5 index. No endpoint accepts SQLite files. Keep PostgreSQL enforcement and patch the runtime library. Opening untrusted databases in the image remains a risk. |
| [CVE-2026-119379](https://security-tracker.debian.org/tracker/CVE-2026-119379) `sqlite3` | SQLite | Trixie affected. Debian unstable fixed `3.54.1-2`. | Requires SQLite session changeset application. RelayNote sync sends JSON to SQLAlchemy and PostgreSQL, with no SQLite changeset consumer. Avoid adding that path and track the patch. The shared library is still present. |
| [CVE-2026-16742](https://security-tracker.debian.org/tracker/CVE-2026-16742) `systemd` | systemd | Trixie affected. Debian unstable fixed `262.2-1`. | Libraries are installed but `systemd-homed` was absent from the runtime executable check. Uvicorn runs directly and no homed-managed account is used. Confirm host OS coverage separately. |
| [CVE-2026-54369](https://security-tracker.debian.org/tracker/CVE-2026-54369) `acl` | ACL | Trixie affected. Debian unstable fixed `2.4.0-1`. Debian tracks an ABI change and lists no individual trixie backport. | The flaw requires a privileged caller using pathname ACL functions on an untrusted path. RelayNote performs no ACL changes on request data. Run with no elevated service identity or capabilities. Other privileged image use remains a risk. |
| [CVE-2026-76642](https://security-tracker.debian.org/tracker/CVE-2026-76642) `util-linux` | util-linux | Trixie affected. Debian unstable fixed `2.42.3-1`. Bookworm lacks the affected code. | `mount` is installed. The affected path involves privileged external mount helpers. The app does not mount filesystems. Require no-new-privileges, drop capabilities, and prohibit privileged deployments. Privileged image reuse would change the assessment. |
| [CVE-2026-78408](https://security-tracker.debian.org/tracker/CVE-2026-78408) `util-linux` | util-linux | Trixie affected. Debian unstable fixed `2.42.4-1`. Bookworm lacks the affected code. | `nsenter` is installed. The vulnerable path needs an operator to invoke it as root in the relevant namespace configuration. Do not use the API image for host or cgroup administration. Operator and host risks remain separate. |
| [CVE-2026-78409](https://security-tracker.debian.org/tracker/CVE-2026-78409) `util-linux` | util-linux | Trixie affected. Debian unstable fixed `2.42.4-1`. Bookworm lacks the affected code per Debian tracker notes. | Requires an authorized mount entry and the affected detached-tree path. The image's `fstab` contains no configured entries. Drop capabilities and avoid adding mount entries. Keep patch tracking if runtime or host prerequisites change. |
| [CVE-2026-78410](https://security-tracker.debian.org/tracker/CVE-2026-78410) `util-linux` | util-linux | Trixie affected. Debian unstable fixed `2.42.4-1`. Bookworm has a fixed distribution build at `2.38.1-5+deb12u1`. | The vendor describes a privileged restricted bind-mount path and a writable ancestor. The image has no authorized `fstab` mount entries. Prevent privilege escalation and avoid mounting runtime host data. Risk remains under privileged reuse. |
| [CVE-2026-9538](https://security-tracker.debian.org/tracker/CVE-2026-9538) `perl` | Perl | Trixie affected, fix deferred by the scanner feed. Debian unstable fixed `5.44.0-3`. | `perl-base` exists but `perl -MArchive::Tar -e 1` could not load the affected module. The application never passes archives to Perl. Avoid installing the module or exposing archive extraction. The package-level finding remains tracked. |

No confirmed exploit path was established for these checks. The controls reduce exposure under
the measured deployment assumptions. Acceptance of any residual High finding requires the
owner to record the exact image digest, constraints, review date and rescan deadline.

## Phase 4A-3 advisory review

Rechecked all 13 linked Debian tracker entries on November 25, 2026. All still list the
installed source versions as affected in trixie. None lists a fixed trixie or trixie-security
release. The running local image's 13 layer diff IDs matched the unfiltered Phase 4A-2
scan. Package versions matched that inventory, including the existing Zstandard update.
The local API ran as UID 999 without `mount`, with zero bounding and effective capabilities
and `NoNewPrivs` set. The test runtime used Uvicorn over TCP. This confirms those controls
locally. The ingress and production platform still need verification.

The reported 49 High package matches across 13 advisories and zero Critical findings are
from the matching image's Phase 4A-2 scan. Phase 4A-3 checked the vendor status of those
findings. Promotion still needs a current unfiltered scan and either a fix or justified owner
acceptance for every blocking finding on the exact release digest. Owner acceptance is pending.

## Image selection and reproduction

Trivy 0.76.2 used database schema 2, updated `2026-11-25T13:07:24.554567818Z`, downloaded
`2026-11-25T18:15:32.193269792Z`, and due for update `2026-11-26T13:07:24.554567247Z`.
Both scans used the same database with no advisory filters.

| Debian 13.8 image | Critical | High matches | Unique High advisories | Medium | Low | Unknown |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Phase 4A image rebuilt | 0 | 53 | 13 | 76 | 77 | 18 |
| Phase 4A-2 runtime | 0 | 49 | 13 | 75 | 76 | 18 |

- Baseline image config digest is `sha256:c5d4d4f0edb5815f5e12e5d53cdba0520e434067cc6238fd1db652ce43ed78ad`.
- Remediated image config digest is `sha256:db445d7d9bdb328f81c6a6f78b49ff4bb94ab7b2e9d6c075bbf1c89072dc0b6c`.
  The local amd64 manifest is `sha256:95b661bec81e0d5733b8d5b101f6002ba75eba3ae5ee8763e8fc8443e4e9f356`.
- The four removed High matches were the `mount` package entries for the four util-linux
  CVEs. Other binaries from that source remain. The scan reported zero Python package
  findings in both images. Keep the exact digest attached to the owner risk decision.

Keep the pinned Python 3.12.16 trixie base. The runtime drops the optional Debian `mount`
package after dependency installation. APT's dry run selected only `mount` for removal.
The loader libraries and package metadata remain available to the scanner. APT treats
`ncurses-bin`, `util-linux`, and `perl-base` as essential. Removing `openssl-provider-legacy`
would break the installed `libssl3t64` dependency. Keep those packages intact and review
patches from the vendor. `docker compose` drops all API capabilities and sets
`no-new-privileges` even though the image already uses UID 999.

The official pinned Python 3.12.16 bookworm alternative was built and scanned against the
same database. Debian's tracker confirms differences for OpenSSL QUIC and util-linux,
including a backport for CVE-2026-78410. The complete image was 76.7 MB versus 75.2 MB for
the selected image and reported **2 Critical and 100 High matches across 30 High advisory
IDs**. The Critical matches were `libsqlite3-0` CVE-2025-7458 and `zlib1g` CVE-2023-45853.
Bookworm is under LTS through June 30, 2028 for amd64. Its `libzstd1` `1.5.4+dfsg2-5` is
affected by CVE-2026-124851, which the current trixie image already patches. Keep the trixie
runtime. A pinned Debian 13 Distroless Python image reports Python 3.13.5 and omits the shell
used by the migration and run commands. Treat it as a separate ABI and entrypoint migration
candidate.
[Debian 12 LTS](https://www.debian.org/releases/bookworm/) · [Zstandard tracker](https://security-tracker.debian.org/tracker/CVE-2026-124851) · [Distroless images](https://github.com/GoogleContainerTools/distroless)

On a Linux scanner host with Docker and Trivy 0.76.2 installed, save the exact deployable
target and the database metadata. Keep baseline and candidate comparisons on the same feed.

```bash
scan_results=$(mktemp -d)
docker build --target runtime -t relaynote:release-scan .
docker image inspect relaynote:release-scan --format '{{.Id}} {{.Size}} {{.Os}}/{{.Architecture}}'
trivy image --cache-dir "$scan_results/cache" --download-db-only --no-progress
cp "$scan_results/cache/db/metadata.json" "$scan_results/trivy-db.json"
trivy image --cache-dir "$scan_results/cache" --skip-db-update --scanners vuln \
  --format json --output "$scan_results/runtime-image.json" relaynote:release-scan
```
