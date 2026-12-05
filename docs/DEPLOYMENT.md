# Deployment

Target: one Linux host (2 vCPU, 4 GB RAM, 40 GB disk is ample) running Docker Compose. Nothing has been
deployed to live infrastructure yet; do so only with the owner's authorization.

## What runs

| Service | Image | Role |
| --- | --- | --- |
| `postgres` | postgres:17-alpine | Database, data in the `pgdata` volume |
| `migrate` | `Dockerfile` target `migrate` | Runs `prisma migrate deploy`, then exits |
| `api` | `Dockerfile` target `runtime` | API on port 4000 (internal only), serves the web app, healthcheck on `/api/v1/health` |
| `worker` | same image as `api` | Job queue and schedules (`node dist/worker.js`) |
| `caddy` | caddy:2-alpine | Ports 80/443, automatic TLS for `SITE_ADDRESS`, reverse proxy to `api` |

Start order is enforced: postgres healthy → migrate completes → api healthy → worker and caddy.

## First deployment

1. Point a DNS A/AAAA record (for example `crm.example.com`) at the host. Open ports 80 and 443 only.
2. Install Docker Engine and the Compose plugin. Clone the repository.
3. Create `.env` from `.env.example` and set at least:
   - `APP_ENV=production`, `APP_ORIGIN=https://crm.example.com`, `SITE_ADDRESS=crm.example.com`
   - `POSTGRES_USER`, `POSTGRES_PASSWORD` (long random), `POSTGRES_DB=everthere`
   - `ENCRYPTION_KEY` — generate once and also store it in your password manager:
     `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
   - `GHL_WRITES_ENABLED=false` until the go-live steps in [GHL_INTEGRATION.md](GHL_INTEGRATION.md) are done
   - `MFA_REQUIRED_FOR_PRIVILEGED=true`
   - `BOOTSTRAP_OWNER_EMAIL`, `BOOTSTRAP_OWNER_PASSWORD`, `BOOTSTRAP_OWNER_NAME`
   `DATABASE_URL` is built by Compose from the `POSTGRES_*` values.
4. Build and start:

   ```sh
   docker compose up -d --build
   ```

5. Create the workspace and first owner (runs once; safe to re-run, it does not duplicate):

   ```sh
   docker compose run --rm api node dist/seed.js
   ```

   Then remove `BOOTSTRAP_OWNER_PASSWORD` from `.env`.
6. Sign in at `https://crm.example.com`, enrol the authenticator app, change the password, and invite the team
   from Team management.
7. Schedule backups (below) and confirm one completes.

## Updating

```sh
git pull
sh scripts/backup.sh
docker compose build
docker compose up -d
```

`up -d` re-runs `migrate` before the new API starts. If the migration fails, the old API keeps running; read
`docker compose logs migrate` and see [ROLLBACK.md](ROLLBACK.md).

## Backups

```sh
sh scripts/backup.sh
```

Writes `backups/everthere-<UTC timestamp>.dump`, verifies it with `pg_restore --list`, keeps 14 days locally
(`KEEP_DAYS` to change). Schedule it daily with cron, and copy dumps to encrypted off-host storage — they
contain customer personal data. Example crontab line:

```cron
15 3 * * * cd /opt/everthere && sh scripts/backup.sh >> backups/backup.log 2>&1
```

Restore: `sh scripts/restore.sh backups/<file>.dump` (asks you to type RESTORE, takes a safety backup first).

## Monitoring

- `docker compose ps` — health of every service.
- System settings → Health (administrators): database, worker heartbeat, queue depth, failed jobs, GHL status.
- Logs are JSON on stdout: `docker compose logs -f api worker`. Ship them to your log tool if you have one;
  secrets and contact details are already redacted.
- GoHighLevel integration → Jobs shows the dead-letter list.

## Environment variables

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `APP_ENV` | yes | — | `development`, `test`, `staging`, `production` |
| `APP_ORIGIN` | yes | — | Public origin; must be `https://` in production |
| `DATABASE_URL` | yes | — | Set by Compose in Docker |
| `ENCRYPTION_KEY` | yes | — | 32 bytes, base64 |
| `PORT` | no | 4000 | |
| `LOG_LEVEL` | no | info | |
| `GHL_WRITES_ENABLED` | no | false | Holds all outbound GHL writes when false |
| `GHL_API_BASE_URL` | no | services.leadconnectorhq.com | |
| `GHL_WEBHOOK_PUBLIC_KEYS` | no | GHL's published keys | Comma-separated PEM, `\n`-escaped |
| `MFA_REQUIRED_FOR_PRIVILEGED` | no | true | |
| `SESSION_IDLE_MINUTES` | no | 60 | |
| `SESSION_ABSOLUTE_HOURS` | no | 12 | |
| `UPLOAD_MAX_BYTES` | no | 10 MB | Import file size limit |
| `SITE_ADDRESS`, `POSTGRES_*` | Docker | — | Compose only |
| `BOOTSTRAP_*` | first run | — | Seed only |
