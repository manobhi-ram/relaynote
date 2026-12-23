# Run the private RelayNote experiment locally

Use Docker Desktop or a supported Linux Docker Engine with Compose, Python 3,
OpenSSL, and curl. Use a fresh absolute path outside the repository. The default
listen address is IPv4 loopback. Before a later private-network run, approve the
hosting and tester list, scan exact images, record advisory decisions, and verify
provider/network isolation with synthetic users.

```bash
export RELAYNOTE_EXPERIMENT_PORT=58443
state="$(mktemp -d /tmp/relaynote-experiment.XXXXXXXX)/instance"
scripts/experimental-local init "$state"
scripts/experimental-local start "$state"
scripts/experimental-local tls-check "$state"
scripts/experimental-local account "$state" tester@example.com
```

Enter a generated passphrase of 12–128 characters when prompted. For automation,
pass one line through standard input with `--password-stdin`. Use a separate
synthetic identity per tester. The registration endpoint refuses new accounts.
The browser UI includes a Register tab used in normal development.

For a device authorized to reach the local gateway, trust the generated
`gateway/client-ca.crt` in a dedicated test browser or system profile. Bundle the
client key and certificate into a protected PKCS#12 file with an interactive
export password, import it to the test profile, and visit
`https://127.0.0.1:58443`. Remove the CA and client identity after testing. The
local server certificate covers `localhost` and `127.0.0.1` for two days.
Keep CA keys out of device bundles. Use the same origin across reloads.

```bash
openssl pkcs12 -export -inkey "$state/client/client.key" \
  -in "$state/client/client.crt" -out "$state/client/tester.p12"
# Use the same synthetic password from account provisioning.
read -rs experiment_password
printf '%s\n' "$experiment_password" | python3 ops/experimental/smoke.py \
  "$state" "$RELAYNOTE_EXPERIMENT_PORT" tester@example.com
unset experiment_password
```

The smoke probe exercises built assets, login, forbidden registration, a stale
edit conflict, bounded pull, idempotent replay and stale-generation refusal.
Browser tests separately cover offline editing, recovery and concurrent devices.
Use an isolated browser profile to avoid mixing existing offline notes.
Offline editing starts from a loaded workspace. A hard reload while offline
still depends on available application assets and browser storage.

## Observe and recover

```bash
scripts/experimental-local status "$state"
scripts/experimental-local tls-check "$state"
scripts/experimental-local stop "$state"
scripts/experimental-local resume "$state"
```

Watch the gateway's fixed log fields for login 401/429, sync 409/5xx, readiness
503 and latency. The API separately logs the fixed `sync_generation_mismatch`
and `sync_history_unavailable` event labels. The logs omit credentials, request
paths, note bodies and conflict payloads. Docker rotates each service log at
5 MiB with two files. Use `docker stats --no-stream` scoped to this project
and check health and restart counts with `docker inspect --format`. Never dump
full inspect output when it contains environment secrets. A readiness failure
can indicate missing ledger, wrong witness, or an unreachable database.
Check these separately before starting or resuming traffic.

Run `bash scripts/check-staging-db` for an isolated dump and restore rehearsal.
For an actual experiment restore, close the private route and stop the gateway
and API. Keep the ledger and old database as recovery evidence. Seal and rotate
the ledger with the maintenance role, restore into an isolated database, confirm
schema and runtime grants, bind to the restored witness, then activate. Bring up
the API first and verify stale-generation refusal and current bootstrap before
opening the gateway. Under the same host setup, the maintenance command is
`docker compose --env-file /dev/null -p "$(cat "$state/scope")" -f docker-compose.experimental.yml --profile maintenance run --rm --no-deps maintenance`.
Export the four Compose environment values from [the inventory](experimental-deployment.md#configuration-inventory)
before calling it directly. Follow [the detailed generation procedure](restore-generation.md).

## Teardown and credential rotation

Stop access first. For a disposable lab, rotate credentials by rebuilding the
environment with a new state directory, database, signing key, and CA. Re-enroll
testers with new per-device certificates and synthetic credentials. An old CA
must be removed from gateway trust to invalidate previously issued certificates.
A simple pause uses `stop` and `resume` on the same history. Destroying the
lab removes its scoped database container, volume, network and known secret files.

```bash
# Remove any test-only bundles and copies that you created.
rm -f -- "$state/client/tester.p12"
scripts/experimental-local destroy "$state"
rmdir -- "$(dirname "$state")"
```

Clear the experimental origin's site storage in its dedicated browser profile,
remove the imported certificates, and invalidate any approved network invites.
Keep redacted audit reports outside the state directory. Partial startup leaves
scoped resources for inspection. If migrations, grants and ledger activation
completed, resume with the same database and ledger. For an incomplete
provisioning attempt, remove the scoped instance before creating a fresh one.
Container limits bound CPU, memory and processes. On an eventual VM, set an
explicit database volume capacity and a stop date.

## Local device-boundary qualification

Use a synthetic DNS label in the server certificate. The test maps it to
loopback for an ephemeral local TCP forwarder. It makes no DNS, tailnet, OS
certificate trust or firewall changes.

```bash
export RELAYNOTE_EXPERIMENT_PORT=58443
export RELAYNOTE_EXPERIMENT_TLS_NAME=relaynote-device.test
state="$(mktemp -d /tmp/relaynote-experiment.XXXXXXXX)/instance"
scripts/experimental-local init "$state"
scripts/experimental-local start "$state"
scripts/experimental-local tls-check "$state"
python3 ops/experimental/check_device_access.py "$state" \
  "$RELAYNOTE_EXPERIMENT_PORT" "$RELAYNOTE_EXPERIMENT_TLS_NAME"
```

The forwarder passes raw bytes between loopback sockets. Tests check a trusted
client, no certificate, spoofed identity headers, a wrong server name, and
readiness refusal for missing, malformed, sealed, and mismatched ledgers. The
test restores the original ledger even if a check fails. Run only against the
deliberately disposable instance. The PostgreSQL image contains no ledger,
role environment files or device credentials, and the PostgreSQL data volume
contains database files only. A database dump contains the restored witness.
Keep the separate operator ledger and its backup out of the database restore
procedure.

To exercise the replacement database image in the existing rollback drill:

```bash
docker build -f ops/experimental/Postgres.Dockerfile \
  -t relaynote-experimental-postgres:local .
RELAYNOTE_STAGING_POSTGRES_IMAGE=relaynote-experimental-postgres:local \
  bash scripts/check-staging-db
```

## Mac and iPhone acceptance after approval

1. Record the owner-approved Mac host, named testers, authorized devices,
   planned duration, image digests and remaining security dispositions. Use
   the known laptop on a network you control and a clean test browser profile.
   Start a fresh instance with the approved private tailnet hostname in
   `RELAYNOTE_EXPERIMENT_TLS_NAME`. The generated leaf certificate covers that
   hostname, `localhost` and `127.0.0.1`. Keep the Compose host bind on
   IPv4 loopback.
2. Enroll only the approved Mac and iPhone in the private tailnet. Confirm
   the iPhone identifies the approved tailnet account. Configure a host tag
   and an explicit grant for the approved test source identities and devices
   to that host's single TCP port. Review existing grants and verify that
   unauthorized nodes have no matching route. With approval, the example
   Serve command is `tailscale serve --bg --tcp=8443 tcp://127.0.0.1:58443`.
   Use the command supported by the installed Mac client and disable the
   specific forwarder at teardown with `tailscale serve --tcp=8443 off`.
   Run `tailscale serve status` to inspect the result. These commands
   activate external device access and are reserved for the approved test.
   A candidate grant for an IPv4-only rehearsal is below. Replace both address
   placeholders with the approved devices' exact tailnet addresses, review the
   complete effective policy, and verify which IP family the clients actually
   use. If using device tags or IPv6, authorize those approved sources
   explicitly before the rehearsal.

   ```json
   {
     "grants": [
       {
         "src": ["<approved-mac-ip>/32", "<approved-iphone-ip>/32"],
         "dst": ["tag:relaynote-experiment"],
         "ip": ["tcp:8443"]
       }
     ]
   }
   ```
3. Check that the gateway refuses no-certificate traffic locally before
   transferring credentials. Confirm the Mac LAN IP, public routes, direct
   API port, direct database port, and an unauthorized enrolled device cannot
   reach the service. Confirm that an approved tailnet device with no client
   certificate reaches the TLS refusal and gains no application response.
4. Issue a different short-lived client identity for each device on the
   operator Mac. Use the following example for the iPhone, then repeat in a
   separate directory with a different subject for the Mac. Keep the issuer
   key on the host. The export prompts for a password.

   ```bash
   umask 077
   device_dir="$(mktemp -d /tmp/relaynote-iphone-cert.XXXXXXXX)"
   openssl req -new -newkey rsa:2048 -nodes -subj '/CN=relaynote-iphone-test' \
     -keyout "$device_dir/client.key" -out "$device_dir/client.csr"
   printf 'extendedKeyUsage=clientAuth\n' > "$device_dir/client.ext"
   openssl x509 -req -days 2 -sha256 -in "$device_dir/client.csr" \
     -CA "$state/gateway/client-ca.crt" -CAkey "$state/ca.key" \
     -CAserial "$state/ca.srl" -extfile "$device_dir/client.ext" \
     -out "$device_dir/client.crt"
   openssl pkcs12 -export -in "$device_dir/client.crt" \
     -inkey "$device_dir/client.key" -out "$device_dir/iphone.p12"
   ```

   Transfer only the public CA certificate and the device-specific protected
   identity, preferably using a trusted cable and an approved Apple
   Configurator profile workflow. Leave the PKCS#12 password out of the profile
   and deliver it through a separately approved channel. On macOS, install the
   experiment CA and client identity in the test user's keychain and enable TLS
   trust for the CA. On iPhone, install the approved profiles and, if the CA was
   installed manually, enable its full trust in Settings → General → About →
   Certificate Trust Settings. Remove all experiment trust at teardown.
   Never install the CA private key on a device. [Apple certificate payloads](https://support.apple.com/en-us/guide/deployment/dep91d2eb26/web)
   · [Apple manual CA trust](https://support.apple.com/en-us/102390)
5. Visit the approved private hostname over HTTPS on both devices. Confirm the
   hostname matches and the intended client identity is offered. Check that an
   identity issued by an untrusted CA or a fresh profile with no identity is
   refused. Log in to the same pre-provisioned synthetic account on both
   devices and confirm that API registration is disabled.
6. Create a synthetic note on the Mac and use Sync Now on the iPhone. Verify
   the title, body and version. With its workspace loaded, take the iPhone
   offline, make an edit and wait for local save. Reconnect, sync and confirm
   that the edit arrives on the Mac. An offline hard reload has a separate
   asset availability requirement and is outside this acceptance check.
7. Load the same note version on both devices, disconnect the iPhone, and make
   different edits on each device. Commit the Mac edit, reconnect the iPhone,
   and confirm the conflict preserves both versions. Use **Save Local Version
   as New Note** or an explicit resolution and verify the synchronized result.
8. Sign out, sign in to a second synthetic account, and verify that neither the
   first user's notes nor its conflict history is accessible. Disconnect the
   private mesh and try a fresh request in a clean tab. The remote application
   must be unreachable. A loaded page can retain its local IndexedDB data.
9. Disable the private forwarder first and remove the tester grant or device
   approval. Verify that existing and new connections are revoked. Remove the
   CA and device identities from the Mac and iPhone, remove their protected
   exports, and clear the experiment origin's browser storage. The local
   gateway trusts the client CA and has no individual certificate revocation
   list. If an identity must be invalidated independently of the mesh, close
   access and rebuild the disposable instance with a new CA, then reissue only
   to currently approved devices. Destroy the isolated database and ledger
   after verification. Remove device bundles from their separate operator
   directories and preserve only redacted test evidence.

### Physical-device qualification evidence

Before any device enrollment, record the approved host and device identities,
the approved time window, the tested image IDs, the private DNS name and
the effective TCP grant. In a new browser context, prove denial from a Mac
LAN address and an unauthorized tailnet identity. Try the IP families that
the devices can use. Verify the expected certificate hostname, then try a
wrong hostname, missing identity and an identity issued by a different CA
before enrolling the short-lived certificate on the approved iPhone.
Record lock and device states, expected and actual outputs, and timestamps.
Screenshots and reports must exclude tokens, certificate keys, passwords,
export files and note contents.

After the offline conflict and reconnect check, create a disposable offline
edit and record the queued operation status. Close access while the operator
runs the controlled restore in [the generation runbook](restore-generation.md).
Check readiness fails while the ledger is sealed or the witness is inconsistent.
After the operator binds and activates the new generation, reconnect the
iPhone and Mac. Each client with the old generation must show **Synchronization
needs recovery**. Reload while online and verify the warning and local
evidence persist. Check the restored server workspace separately with a clean
synthetic session and verify the old operation was not reapplied. Check the
recovery export locally with a synthetic identity only. Delete the export
during teardown. Return traffic only after readiness succeeds and both
access probes and generation assertions pass.

Record the Safari and iOS versions from the physical device. A passing
Playwright WebKit run does not complete this checklist. At the end, stop
forwarding, revoke the grant and device certificate access, confirm denial
from the previously authorized device, clear test browser storage, uninstall
the trust profiles, and destroy the disposable instance.
