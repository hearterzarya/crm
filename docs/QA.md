# Quality assurance

## Results (2026-12-05, Windows 11, Node 24.12, PostgreSQL local)

| Gate | Command | Result |
| --- | --- | --- |
| Lint | `pnpm lint` | Clean (Biome recommended; every suppression carries a reason) |
| Typecheck | `pnpm typecheck` | Clean in all three packages (strict, no unused locals/parameters) |
| Shared unit tests | `pnpm --filter @everthere/shared test` | 13 passed |
| API unit tests | `pnpm --filter @everthere/api test` | 70 passed (2026-12-06) |
| API integration tests | (same run, real `_test` database) | 52 passed (2026-12-06) |
| Browser E2E | `pnpm test:e2e` with `PW_CHANNEL=msedge` | 15 tests; one intermittent refinery failure on 2026-12-06, see [LEAD_REFINERY_QA.md](LEAD_REFINERY_QA.md) |
| Production build | `pnpm build` | Web build + bundled API/worker/seed succeed |
| Production bundle smoke test | `node dist/server.js` from a `pnpm deploy --prod` folder | Health 200, sign-in reaches the DB, SPA fallback serves `index.html`, unknown API routes 404 |

**Not run locally:**

- E2E on Playwright's bundled Chromium. The browser download was not approved in this environment, so the
  suite ran on the installed Microsoft Edge (same Chromium engine). CI installs Chromium and runs it there.
- Docker image build. The Docker daemon was not running on the development machine. The Compose file was
  validated with `docker compose config`; CI builds both images.
- Anything against a live GoHighLevel location (no credentials provided). GHL behaviour is tested with recorded
  response shapes and stubbed `fetch`.

## What the tests cover

**Shared** — money parsing in integer cents and "Not available" formatting; US phone normalization to E.164,
email normalization, masking; time-zone conversion across DST gaps and overlaps; calling windows in local time;
state-to-zone mapping; inquiry and password schemas.

**API unit**

- Eligibility: consent per channel and purpose (latest wins), Do Not Contact, suppression by value, anonymized
  records, service scope and area, contact hours in the customer's zone, unknown zone refused.
- GHL client: bearer token and Version header (never in the URL), 401/403 not retried, burst 429 waits and
  retries, daily limit stops, reads retried on 5xx/timeouts, creates not blindly retried, retry budget; DND
  payloads; database enums identical to shared vocabularies.
- Scoring: documented weights, explanations for unmet factors, only service-related facts as input, bands.
- Pipeline: cumulative stage requirements, consultation satisfies the appointment requirement, lost needs a
  reason, only managers reopen, no-op moves rejected.
- Security primitives: RFC 4226/6238 vectors, drift window, AES-GCM tamper detection, scrypt salting, CSV/XLSX
  formula-injection neutralizing, Ed25519 webhook signatures including key rotation.

**API integration** (real Postgres, real HTTP through Fastify `inject`)

- Generic sign-in errors, lockout after five failures, per-IP rate limit, cookie flags, MFA enforcement, logout,
  cross-origin writes rejected.
- Server-side permissions, agent lead scoping, workspace isolation, PII masking, no secrets in responses.
- Opt-out cascades and DND push, suppressed numbers stay blocked, ineligible call logs are flagged, lifting a
  suppression needs an admin and a reason, bulk assignment respects eligibility.
- Audit log and consent history are append-only at the database level.
- Revenue counts only verified money net of refunds; closing as won never creates a payment; revenue hidden
  from roles without access; agent double-booking refused.
- Forged GHL webhooks rejected and not stored; verified deliveries stored once; signed inquiry intake accepted
  once with consent evidence.
- GHL pushes held when not connected or when writes are disabled (no `fetch` at all); token rejection marks the
  connection invalid and notifies admins; tag changes on a linked contact are pushed; unchanged contacts skipped.
- Automation runs are all-or-nothing: a failing action rolls back the actions before it.
- Imports: dry run, confirmation, only valid non-duplicate rows, permission required.

**Browser E2E** (`apps/web/e2e`)

- Auth: generic wrong-password error; owner signs in with password + authenticator code; agent signs in.
- Owner: all 20 pages render their heading with no error state and no console errors; navigation shows 20
  sections; staff record an inquiry and find it in the command palette; the pipeline refuses Closed Won without a
  consultation and leaves the card in place; Closed Lost requires a reason; opting out blocks calling and hides
  the GHL link; a payment requires verification evidence; theme choice persists.
- Agent: restricted navigation; direct visits to forbidden pages are refused by the server; sign-out ends the session.

## How to run

The API and E2E suites need `TEST_DATABASE_URL` pointing at a database whose name ends in `_test`; both refuse
anything else, because they empty every table.

```powershell
pnpm test
```

```powershell
pnpm test:e2e
```

To use an installed browser instead of Playwright's Chromium: set `PW_CHANNEL=msedge` (or `chrome`).

## Manual checks before a release

See [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md). Visual review was done on screenshots of the dashboard, leads,
Customer 360 and pipeline in light mode during development; dark mode and narrow viewports need a pass by a
person before release.

## Known gaps in automated coverage

- No automated accessibility scan (axe) yet; accessibility was reviewed by hand and through role-based selectors.
- No load test. Expected volume is small (a handful of staff, thousands of records).
- Reports and exports are exercised through the page-load test and unit sanitizing tests, not a per-report
  numeric check.
- Workflow actions are covered by the atomicity test and indirectly (opt-out, notifications); there is no
  test per action type.
