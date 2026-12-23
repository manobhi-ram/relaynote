# RelayNote private experimental deployment

This environment is disposable and uses synthetic notes and accounts. The delivered
configuration publishes HTTPS to host loopback. Provider access and mobile enrollment
require a separate verification before any external testers join.

```mermaid
flowchart LR
    Device["Authorized device with client certificate"] -->|TLS on host loopback| Gateway["Nginx and built React assets"]
    Gateway -->|Internal application network| API["One FastAPI worker"]
    API -->|Runtime role on private database network| DB["Dedicated PostgreSQL 16"]
    Ledger["Operator-owned generation ledger outside DB backup"] -->|Read-only mount| API
    Operator["One-off maintenance task"] -->|Migration role| DB
    Operator -->|Controlled updates| Ledger
```

Only the gateway publishes a port. Nginx verifies a client certificate on every
application route and serves React and the API on one HTTPS origin. RelayNote login
is still required. The API enforces disabled registration, disables OpenAPI exposure,
and uses one worker with bounded concurrency. The internal application network connects
the gateway to FastAPI. The separate internal database network connects FastAPI
and the one-off maintenance task to PostgreSQL. PostgreSQL has no published port,
and the gateway has no interface on its network. Host and Docker administrators are
trusted. The same-host PostgreSQL connection uses the isolated bridge. A remote
database would require a reviewed private route and certificate verification.

## Private access choices for a later experiment

| Approach | Tester authentication and devices | Origin and HTTPS | Cost and operations |
| --- | --- | --- | --- |
| Private mesh with TCP forwarding (recommended) | Invite named users. Limit the access rule to their approved Mac and mobile devices through enrollment and device/identity policy. Issue a separate short-lived client certificate per device, plus a synthetic app account. | Forward only TCP 8443 through a private mesh to gateway loopback. Preserve TLS through to Nginx. Use a private DNS name in the server certificate SAN and install the experiment CA on each tester device. Verify mTLS and HTTPS trust on Mac, iOS and Android as applicable. | On existing hardware, estimated incremental hosting cost is $0/month, excluding power and internet, assuming the team qualifies for the Personal plan. Certificate issuance and profile removal are operator tasks. [Tailscale Personal pricing](https://tailscale.com/pricing) · [Private TCP services](https://tailscale.com/docs/features/tailscale-services) |
| Identity-aware HTTPS gateway with an outbound tunnel | Enforce an explicit identity allowlist, IdP MFA and a short session. Users can sign in on multiple browsers. Verify enrollment and access denial on an unauthorized account. | The provider terminates browser TLS. Before adopting this path, design and verify an authenticated tunnel-to-origin connection and Access-token validation at the origin boundary. Keep the application origin and PostgreSQL off public routes. This requires a separate gateway configuration. | Estimate $0/month for the gateway if a suitable free entitlement and domain are already available. Domain registration, provider seats and logs may add costs. Centralized identity is convenient, with DNS, IdP and tunnel operation to manage. [Access protection](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/require-access-protection/) · [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) |

Use a private mesh on existing hardware for the first trial. Keep the loopback binding,
authorize the specific users and port, preserve end-to-end transport TLS to Nginx,
and leave any public sharing feature disabled. Test from an unauthorized network and
device before admitting users. The local configuration issues a loopback certificate
and exercises mTLS with a local client. Remote ACLs and mobile trust are unverified.

If an existing machine is unavailable, budget **$15–$35/month** as a planning range
for one small VM with roughly 2 vCPU and 4 GB RAM, same-host disposable PostgreSQL,
and small storage. Taxes, transfer, backup storage, domain fees and paid access seats
are excluded. Validate the live quote before approval. Estimate **$0/month** on the
current Mac under the free-plan assumptions above. Prefer pre-approved billing alerts
at 50%, 80% and 100% of the cap and an explicit shutdown deadline. An alert alone
does not cap spending. [Example VM price schedule](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/)

## Configuration inventory

| Setting or file | Purpose |
| --- | --- |
| `RELAYNOTE_EXPERIMENT_DIR` | Absolute operator-owned directory outside the repository. |
| `RELAYNOTE_EXPERIMENT_PORT` | Host loopback HTTPS port, default 8443. |
| `RELAYNOTE_EXPERIMENT_DB_NETWORK` | Dedicated external-to-Compose internal Docker network. |
| `RELAYNOTE_OPERATOR_UID`, `RELAYNOTE_OPERATOR_GID` | Owner of the ledger directory for the one-off maintenance task. |
| `runtime.env`, `migration.env` | Separate `DATABASE_URL` secrets and `SECRET_KEY` values. The maintenance job's placeholder key is independent of the API signing key. |
| `postgres.env`, `roles.env` | Local database administrator and setup secrets. Keep them outside app and gateway mounts. |
| `history/history.json` | Authoritative history, excluded from PostgreSQL data volumes and dumps. |
| `gateway/`, `client/`, `ca.key` | Gateway credentials, device credential, and issuer key respectively. Only the gateway files are mounted into Nginx. |
| `ENVIRONMENT`, `API_DOCS_ENABLED`, `REGISTRATION_ENABLED`, `SYNC_HISTORY_FILE` | Compose fixes these to `production`, `false`, `false`, and `/sync-history/history.json`. |

[Runbook](experimental-runbook.md) · [Security and approval gates](experimental-security.md)

## Phase 4B-2B private device design

The local launcher still publishes only `127.0.0.1`. A later approved deployment
would forward a single TCP port inside a dedicated private tailnet to that
loopback socket. Keep the TLS session intact from the browser to Nginx. Nginx
checks the device certificate against the experiment CA. RelayNote then checks
the synthetic user's credentials and note ownership. The gateway strips
forwarded client-certificate and Tailscale identity headers on API requests.
The API and database stay on their existing separate internal networks.

| Private forwarding | Authentication boundary | Result for client certificates |
| --- | --- | --- |
| Tailscale Serve raw TCP | Tailnet device enrollment and narrow grant, Nginx mTLS, and RelayNote login | The original TLS handshake reaches Nginx, so the same client certificate is required on both loopback and forwarded requests. This is the recommended path. |
| Tailscale Serve HTTPS | Tailnet enrollment and narrow grant, TLS to Serve, plus RelayNote login | Serve terminates browser TLS. Any origin TLS handshake is a second session. The current Nginx mTLS policy cannot verify the original browser identity in that session. Adopting this option would require a reviewed private-only origin configuration and explicit acceptance of mesh device authorization as the device boundary. Equivalent client-certificate enforcement has not been established. |

The later acceptance test uses raw TCP and requires positive proof for the
single approved hostname and port and negative proof from other devices,
the LAN address and devices outside the tailnet. Audit all effective grants
because a broad existing rule can also authorize access. Keep public sharing,
router port forwarding and wildcard host publishing disabled. Mac and iPhone
provider enrollment, HTTPS trust, and mobile browser behavior remain unverified
until the owner approves the device test. [Tailscale Serve CLI](https://tailscale.com/docs/reference/tailscale-cli/serve)
· [Tailnet grants](https://tailscale.com/docs/features/access-control/grants)

The expected incremental charge is $0 on existing hardware if the owner
qualifies for the Personal plan and its allowed user count. No VM, domain
purchase or paid gateway is required for the documented raw TCP option. Confirm
the plan and any private HTTPS prerequisites on the approved account before use.
Use a stop time for the disposable experiment. [Personal plan](https://tailscale.com/pricing)
