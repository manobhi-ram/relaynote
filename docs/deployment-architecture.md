# Deployment architecture

Use a dedicated HTTPS origin. The static React build and FastAPI share that origin, with
managed PostgreSQL reachable only from authorized app or migration workloads. Put staging
behind a private access gate and use synthetic accounts and content until sign-off.

```mermaid
flowchart LR
    B[Browser with tab session and IndexedDB] -->|HTTPS| E[DNS and trusted HTTPS ingress]
    E -->|root and static assets| F[Vite build on static hosting]
    E -->|preserve /api/v1 paths| A[FastAPI web service]
    E -.->|internal /ready probe| A
    A -->|TLS with certificate verification and runtime role| P[(Managed PostgreSQL)]
    M[One release migration job] -->|migration role| P
    P --> R[Encrypted backups and tested restore]
    E -.-> O[Redacted metrics and operational alerts]
    A -.-> O
```

## Hosting options

Public list prices checked November 25, 2026. Estimates are USD per month for one region,
one always-on app instance, one non-HA DB, light traffic, and one environment. Domain
registration, taxes, extra storage, bandwidth, retained exports and a second environment
are excluded. These are estimates and provider configuration remains unverified.

| | DigitalOcean App Platform + Managed PostgreSQL | Render web service + paid Render Postgres |
| --- | --- | --- |
| Estimate | **$25.15** with fixed shared 1 GiB app at $10, static component at $0, and basic 1 GiB managed PostgreSQL at $15.15. The listed 512 MiB app would total $20.15 if measured memory and Argon2 concurrency allow it. | **About $13 plus applicable storage** at $7 for a 512 MB web service and $6 for entry PostgreSQL compute. A larger instance may be needed after measuring memory and concurrency. |
| Routing and complexity | One App Platform app with a static component at `/` and API ingress at `/api`, preserving the path prefix. Use the service's own health setting for `/ready`. Managed DB trusted sources restrict connectivity. | One Docker web service with React static files and FastAPI behind the same entrypoint. Phase 4B must package the static build with an origin server or proxy. Run PostgreSQL in the same region and use its private endpoint. |
| Persistence and free tier | Paid managed DB has daily backups and seven days of point-in-time recovery. Static-only free tier has transfer limits and no dynamic backend. The $7 development database is a separate offering and lacks managed backup functionality. | Paid DB includes point-in-time recovery. Hobby's documented recovery window is three days. Free DB expires after 30 days and has no backups. Free web services can idle. |
| Secrets and release | Set protected run-time app env and separate DB migration credentials. Build frontend assets with public variables only. Run one migration job and promote a tested revision. App Platform retains revisions for rollback. | Use runtime environment variables or secret files. Prefer deploying a prebuilt image to keep runtime secrets outside builds. Run migrations in the paid pre-deploy command with its own credentials, or from one explicit release job. Roll back the app image and check schema compatibility. |

Provider references for DigitalOcean. [App Platform pricing](https://www.digitalocean.com/pricing/app-platform) · [Managed Database pricing](https://www.digitalocean.com/pricing/managed-databases) · [Ingress and secret scopes](https://docs.digitalocean.com/products/app-platform/reference/app-spec/) · [Managed PostgreSQL backups](https://docs.digitalocean.com/products/databases/postgresql/how-to/restore-from-backups/) · [Development database backups](https://docs.digitalocean.com/support/how-do-i-back-up-my-dev-database-on-app-platform/) · [Rollbacks](https://docs.digitalocean.com/products/app-platform/how-to/manage-deployments/)

Provider references for Render. [Pricing](https://render.com/pricing) · [Free tier](https://render.com/docs/free) · [PostgreSQL recovery](https://render.com/docs/postgresql-backups) · [Deployment and migrations](https://render.com/docs/deploys) · [Secrets](https://render.com/docs/docker-secrets) · [Rollbacks](https://render.com/docs/rollbacks)

**Recommendation** Start private staging with the DigitalOcean design. Native same-origin
routing and a separate static component let the current Vite build and API container ship
independently. Verify memory and traffic on the smallest suitable tier before exposing the
service. Render is the lower starting-cost option when packaging one same-origin entrypoint
is acceptable.

## Environment inventory

| Setting | Scope and handling |
| --- | --- |
| `ENVIRONMENT` | `development`, `test`, or `production`. Use production semantics in staging. SQLite is restricted to test mode. |
| `DATABASE_URL` | Secret. SQLAlchemy PostgreSQL DSN using psycopg. Use provider CA and `sslmode=verify-full` and set `connect_timeout` for remote databases. Runtime and migration jobs supply different roles through this variable. |
| `SECRET_KEY` | Secret per environment. Generate high-entropy random material and keep it in the host's secret manager. Rotation forces sign-in again. |
| `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_ALGORITHM`, `ACCESS_TOKEN_EXPIRE_MINUTES`, `APP_NAME` | API runtime configuration. Use distinct issuer/audience per environment. Algorithm is fixed to HS256 in the application. Lifetime defaults to 30 minutes. |
| `API_DOCS_ENABLED` | Optional flag. Defaults off in production and on in development and test. |
| `VITE_API_BASE_URL`, `VITE_DEV_API_TARGET` | Public frontend build and dev proxy settings. Leave the build base URL blank for same-origin traffic. Dev proxy target never belongs in the production ingress. |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_PORT`, `POSTGRES_TEST_DB`, `TEST_DATABASE_URL` | Local Compose and isolated test settings. The local admin password and test DSN are secrets. Use managed roles and separate DBs in staging and production. |
| `BENCHMARK_POSTGRES_DB`, `BENCHMARK_POSTGRES_USER`, `BENCHMARK_POSTGRES_PASSWORD`, `BENCHMARK_SECRET_KEY` | Isolated benchmarking fixture. Keep credentials private and benchmark data disposable. See [benchmark settings](benchmarking.md). |
| `RELAYNOTE_E2E_SERVER`, `RELAYNOTE_LIVE_E2E`, `RELAYNOTE_REQUIRE_BROWSER_PASS`, `RELAYNOTE_BROWSER_REPORT`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | Browser verification, strict results and optional local executable override. The test server flag disables hot reload. Keep staging secrets out of CI jobs. |

## Edge and release requirements

- Terminate TLS at trusted ingress, redirect HTTP, and enable HSTS after end-to-end HTTPS
  validation. Restrict the origin to ingress and set Uvicorn trusted proxy IPs explicitly for
  that topology. Gate staging at the network or edge and keep the bearer Authorization header
  available for the API. Preserve it across the internal proxy and verify that request logs
  exclude credentials, bodies, and raw note identifiers.
- Set static CSP with `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self';
  img-src 'self' data:; font-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none';
  form-action 'self'`. Test the production build and export downloads in Report-Only first.
  Allowlist any asset required by observed behavior. Keep development Vite connections out of
  the deployed policy. Put a long immutable cache policy on hashed assets and revalidate HTML.
  Honor the API's `no-store` response on all API paths.
- Keep production network and secrets separate from staging. Apply PostgreSQL schema changes
  once with `alembic upgrade head` through an exclusive release job. Verify `alembic current`
  and `alembic check`. Promote immutable app and frontend artifacts only after readiness passes.
  Deploy migration-compatible artifacts and keep the previous artifact and configuration
  available for application rollback.
- Use `/health` for process liveness and `/ready` for dependency health. Set alerts for failed
  readiness, outage duration, 5xx/429 trends, p95 latency, database connection/lock pressure,
  storage growth and backup failures. Start with provider dashboards and synthetic probes.
  [Operations and launch gates](production-readiness.md)
