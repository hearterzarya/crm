# Architecture

## Shape

A modular monolith in one pnpm workspace:

```
            browser
               │  HTTPS (Caddy)
               ▼
   ┌───────────────────────┐        ┌───────────────────────┐
   │ API (Fastify)         │        │ Worker                │
   │  /api/v1/*  + web app │        │  job queue, schedules │
   └──────────┬────────────┘        └──────────┬────────────┘
              │          PostgreSQL            │
              └──────────────┬─────────────────┘
                             │ (worker only)
                             ▼
                    GoHighLevel API v2
```

- **API** (`apps/api/src/server.ts`): authentication, permission checks, validation, domain logic, audit.
  In production it also serves the built web app, so the browser talks to one origin.
- **Worker** (`apps/api/src/worker.ts`): claims jobs from `OutboxEvent` with `FOR UPDATE SKIP LOCKED`, runs
  them with retries and backoff, and runs schedules (GHL reconciliation every six hours, membership renewal
  reminders). Also runs on-demand jobs such as imports and scoring recalculation. Writes a heartbeat the health
  page reads.
- **Web** (`apps/web`): a React single-page app. All data comes from the API; no business rule lives only here.
- **Shared** (`packages/shared`): enums with labels, the permission catalogue and roles, zod input schemas,
  money, phone and time helpers. Both apps import the same definitions.

## Modules (API)

| Module | Owns |
| --- | --- |
| `auth` | Sign-in, sessions, TOTP MFA, password change |
| `admin` | Users, roles, settings, notifications, search, saved views, health |
| `leads`, `customers` | Inquiries, Customer 360, contact methods, consent, suppression, opt-out, anonymization |
| `pipeline` | Opportunities, stage moves, analytics |
| `operations` | Call queue and log, appointments, tasks, agents |
| `tickets` | Support tickets and their events |
| `revenue` | Payments, refunds, service plans, memberships |
| `sources` | Lead sources, signed inquiry webhooks, campaigns, spend, discovery |
| `workflows` | Automation definitions, versions, runs |
| `imports`, `reports` | CSV/XLSX import with dry run; reports and CSV/XLSX/PDF export |
| `integrations` + `integrations/ghl` | GHL connection, mapping, sync, webhooks |

Business rules are in `apps/api/src/domain/` (eligibility, pipeline requirements, scoring, outbox, audit,
workflows, imports, metrics) so routes, jobs and tests use the same code.

## Request lifecycle

1. Fastify assigns a request ID and logs with secrets redacted.
2. Rate limit (600/min per IP overall; 10/min on sign-in and MFA).
3. For state-changing requests, the `Origin` header must equal `APP_ORIGIN` (CSRF defence; cookies are also
   `SameSite=Lax`, `HttpOnly`, and `Secure` in staging and production).
4. Session cookie → session row → user, roles and permissions (`ctx`).
5. `preValidation: can(...)` checks the permission; zod validates params, query and body.
6. Handler runs domain logic in a transaction, writing an audit entry and any outbox jobs in the same transaction.
7. Errors map to `{ error: { code, message, details? }, requestId }`.

## Decisions (ADRs)

**ADR-1 Modular monolith over services.** One small team, one database, strong consistency needs (audit and
outbox in the same transaction). Modules have clear seams if one ever needs extracting.

**ADR-2 Postgres job queue over Redis/BullMQ.** Jobs are enqueued in the same transaction as the change that
causes them, so a rollback never leaves an orphan job and a commit never loses one. Volume is low (thousands
per day). `SKIP LOCKED` gives safe concurrency across worker replicas.

**ADR-3 Sessions in Postgres with an HTTP-only cookie over JWTs.** Immediate revocation (sign-out everywhere,
disable user, password change), idle and absolute timeouts, nothing token-like in browser storage.

**ADR-4 Private Integration Token for GHL.** Single location, internal tool: a location-scoped token avoids an
OAuth marketplace app. The token is encrypted with AES-256-GCM using `ENCRYPTION_KEY`, write-only via the API,
and never returned. OAuth can be added later behind the same client.

**ADR-5 GHL writes disabled by default.** `GHL_WRITES_ENABLED=false` holds outbound writes in the outbox
(`held`) so development, tests and staging can never touch real customer records. Enabling it is a deliberate
production decision.

**ADR-6 Internal stage keys, mapped GHL stage IDs.** The pipeline's 11 stages are fixed in code; GHL stage IDs
are read live from the connected location and mapped by an administrator. Nothing guesses an ID.

**ADR-7 The API serves the web app.** One origin means first-party cookies, no CORS, and a simple Origin check.

**ADR-8 Bundle the API with esbuild; keep dependencies external.** Fast cold start and small images, while
packages with runtime file access (pdfkit fonts, Prisma's runtime) load from `node_modules` as published.

**ADR-9 Real database in integration tests.** Tests run against a dedicated `_test` Postgres database (guarded
by name) rather than mocks, because most risk is in queries, transactions and constraints.
