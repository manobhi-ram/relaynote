# API image private experiment risk review

The reference Linux amd64 API image is
`sha256:8dfd4a02f2a4301484580dece5933d7429952e2f5361a26890b223a828be46bf`.
The Phase 4B-2C unfiltered Trivy 0.76.2 rescan reports zero Critical results
and 45 High Debian package matches across the 13 advisories below. The file
was scanned on December 19, 2026 with the vulnerability database updated
on December 18 at 19:11 UTC. The image config digest in the scan report is
`sha256:7da13f526ec9d5e6a4737a003a975afb0b38b7b2d66d55a4065e8b3b34f56814`. The static inventory in Phase 4B-2C ran inside
that same image with networking disabled. The process ran as UID 999. The
inventory confirmed the presence of `infocmp`, `nsenter` and `perl`.
It confirmed the absence of the SQLite shell, `systemd-homed`, ACL command-line
tools, `mount`, `dpkg-source` and the Perl `Archive::Tar` module.

The limited experiment assumes a single non-root API replica with a read-only
root filesystem, no capabilities, no new privileges, no published port and an
isolated PostgreSQL instance. The application accepts bounded JSON and does
not import SQLite databases, archives, terminal data or OS packages. Nginx
verifies a per-device client certificate over end-to-end TLS transport for
the connection. Only approved devices would be able to reach that gateway
through a narrow private-mesh grant. The private mesh further narrows who can
connect. It cannot patch any affected code, protect against a compromised
host, or substitute for the runtime restrictions.

## Per-advisory review

**SQLite packages** means `libsqlite3-0` at `3.46.1-7+deb13u2`.
**util-linux packages** means `libblkid1`, `liblastlog2-2`, `libmount1`,
`libsmartcols1`, `libuuid1` and `util-linux` at `2.41.5-0+deb13u1`,
`bsdutils` at `1:2.41.5-0+deb13u1` and `login` at
`1:4.16.0-2+really2.41.5-0+deb13u1`. Package matches inherit the advisory
for the source package. They do not each identify a separate execution path.

| Advisory | Installed packages and affected component | Reachability, mitigation and remediation |
| --- | --- | --- |
| CVE-2025-69720 | `libncursesw6`, `libtinfo6`, `ncurses-base`, `ncurses-bin` at `6.5+20250216-2`. `infocmp` terminal entry parser. | CLI exists. The API has no terminal-data processing or CLI path. Keep operator shell access restricted. No Trixie fix is listed. Debian unstable lists a fix at `6.6+20251231-1`. [Debian](https://security-tracker.debian.org/tracker/CVE-2025-69720) |
| CVE-2026-119373 | SQLite packages, FTS5 processing. | No SQLite query or database input path in the experimental PostgreSQL deployment. No Trixie fix listed. Debian lists unstable fix `3.54.1-1`. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-119373) |
| CVE-2026-119374 | SQLite packages, FTS5 index handling. | No SQLite file import or stored SQLite query path. No Trixie fix listed. Debian lists unstable fix `3.54.1-1`. Reassess if a database import path is added. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-119374) |
| CVE-2026-119379 | SQLite packages, SQLite session changeset processing. | RelayNote synchronization sends JSON to PostgreSQL and does not run SQLite session changesets. No Trixie fix listed. Debian lists unstable fix `3.54.1-1`. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-119379) |
| CVE-2026-119586 | SQLite packages, SQLite shell recovery. | Shared library remains installed. The shell is absent and the application does not accept database files. No Trixie fix listed. Debian unstable lists `3.55.0-1`. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-119586) |
| CVE-2026-16742 | `libsystemd0` and `libudev1` at `257.13-1~deb13u1`. `systemd-homed` account management. | The affected service is absent. The API does not manage OS accounts. Evaluate host packages separately. No Trixie fix listed. Debian unstable lists `261.2-1`. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-16742) |
| CVE-2026-54369 | `libacl1` at `2.3.2-2+b1`. Privileged pathname ACL operations. | No API path for ACL changes or attacker-selected privileged paths. The ACL utilities are absent. No Trixie fix listed. Debian's fixed newer-release package is `2.4.0-1`. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-54369) |
| CVE-2026-76642 | util-linux packages, `mount` help path. | `mount` is absent. The application does not mount filesystems. Retain the capability drop. No Trixie fix listed. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-76642) |
| CVE-2026-78408 | util-linux packages, `nsenter` cgroup operation. | `nsenter` is present. No API invokes it. Preserve the unprivileged process, omit host cgroup and namespace mounts, and prohibit shell access during the session. No Trixie fix listed. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-78408) |
| CVE-2026-78409 | util-linux packages, mount subtree handling. | Mount CLI and configuration are absent from application operations. Capabilities are dropped. No Trixie fix listed. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-78409) |
| CVE-2026-78410 | util-linux packages, restricted bind mount handling. | The API cannot request bind mounts. Only the trusted operator defines the fixed ledger bind mount, which is read only. No Trixie fix listed. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-78410) |
| CVE-2026-91094 | `dpkg` at `1.22.22`. Quilt source-package unpacking. | `dpkg-source` is absent. No source packages or untrusted artifacts are unpacked by the runtime. No Trixie fix listed. Debian newer releases list `1.23.12`. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-91094) |
| CVE-2026-9538 | `perl-base` at `5.40.1-6+deb13u1`. Perl `Archive::Tar` decoding. | The interpreter is present. The affected module is absent and uploads are not decoded as tar. No Trixie fix listed. Debian newer releases list `5.44.0-3`. [Debian](https://security-tracker.debian.org/tracker/CVE-2026-9538) |

Debian fixed the four util-linux advisories in unstable with `2.42.3-1`.
Wait for a supported Trixie backport or qualify a supported replacement image
as a separate ABI and migration change. Mixing unstable libraries into the
pinned Trixie image would leave that deployment outside its verified package
and ABI baseline. [Debian util-linux release notice](https://tracker.debian.org/news/1793594/accepted-util-linux-2423-1-source-into-unstable/)

## Decision boundary

This review found no demonstrated RelayNote request path to the 13 affected
components under the documented private deployment controls. Each remaining
finding still needs explicit owner disposition before any device exposure.
A limited synthetic experiment could be considered only for a reviewed digest
with independently verified isolation and bounded scope. Any demonstrated
reachable High or Critical issue, broader route, privileged container, or
unverified ingress boundary blocks even that experiment. Leaving the
release gate closed is the current recommendation.
