# everThere CRM

Internal CRM for The Wired Wizards / everThere IT: direct-to-consumer home computer support in the US. It keeps
customer, consent, pipeline, support, payment and membership records, and works alongside GoHighLevel (GHL),
which stays the calling and messaging platform. The CRM does not dial, text or scrape.

> Status: feature-complete for internal testing. **Not yet verified against a live GoHighLevel location**, and
> customer acquisition or calling features must not be enabled for production use until business and legal
> review is complete. See [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md) for what is and is not done.

## Stack

| Layer | Choice |
| --- | --- |
| API | Node 24, Fastify 5, zod, Prisma 7 (Postgres adapter) |
| Worker | Same codebase; Postgres-backed job queue (`OutboxEvent`) |
| Web | React 19, Vite 8, TanStack Query 5, React Router 7, Tailwind CSS 4 |
| Database | PostgreSQL 17 |
| Tests | Vitest (unit + integration against a real `_test` database), Playwright (browser E2E) |
| Deploy | Docker Compose: Postgres, migrate job, API (serves the web app), worker, Caddy (TLS) |

## Run it locally

Prerequisites: Node 24+, pnpm 9 (`corepack enable`), PostgreSQL 15+.

```powershell
pnpm install
```

```powershell
Copy-Item .env.example .env
```

Fill in `.env`: `DATABASE_URL`, `TEST_DATABASE_URL` (a separate database whose name ends in `_test`),
`ENCRYPTION_KEY` (32 random bytes, base64) and the `BOOTSTRAP_*` values for the first owner.

```powershell
pnpm --filter @everthere/api db:generate
```

```powershell
pnpm db:migrate
```

```powershell
pnpm db:seed
```

```powershell
pnpm dev
```

The web app runs on http://localhost:5173 and proxies `/api` to the API on port 4000. Sign in with the
bootstrap owner; owners and administrators must enrol an authenticator app on first sign-in.

Synthetic demo data (clearly labelled, development and test only): set `DEMO_USER_PASSWORD`, then run
`pnpm --filter @everthere/api db:seed -- --demo`. The seed refuses to create demo data when `APP_ENV` is
`staging` or `production`.

## Quality gates

| Command | What it checks |
| --- | --- |
| `pnpm lint` | Biome recommended rules |
| `pnpm typecheck` | Strict TypeScript in every package, including unused locals and parameters |
| `pnpm test` | Shared unit tests and API unit + integration tests (needs `TEST_DATABASE_URL`) |
| `pnpm test:e2e` | Playwright against its own API (port 4100) and web server (port 5174) on the `_test` database |
| `pnpm build` | Web build, then the bundled API, worker and bootstrap script in `apps/api/dist` |

CI runs all five on every pull request (`.github/workflows/ci.yml`) and builds the Docker images.

## Repository layout

```
apps/api        Fastify API, worker, Prisma schema and migrations, tests
apps/web        React app and Playwright suite
packages/shared Enums, permissions, zod schemas, money/phone/time helpers shared by both apps
deploy/         Caddyfile
scripts/        backup.sh, restore.sh
docs/           Product, architecture, security, operations and status documents
```

## Documentation

Start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/SECURITY.md](docs/SECURITY.md) and
[docs/GHL_INTEGRATION.md](docs/GHL_INTEGRATION.md). Operators: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md),
[docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md), [docs/ROLLBACK.md](docs/ROLLBACK.md). Staff:
[docs/USER_GUIDE.md](docs/USER_GUIDE.md). Contributors and coding agents: [docs/AGENTS.md](docs/AGENTS.md).

The software supports compliance processes (consent records, suppression, contact-hour checks, audit logs). It
does not by itself guarantee compliance with the TCPA, state telemarketing rules or privacy law.
