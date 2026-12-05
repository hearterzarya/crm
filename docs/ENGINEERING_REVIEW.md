# Engineering review

A critical review of this build from five perspectives, written to find problems rather than to sell the work.
Each section ends with what was fixed during the review and what remains.

Scope: ~14,000 lines of TypeScript across 85 source files (excluding generated code), 50 database models,
134 API routes, 20 pages.

## 1. Staff engineer: architecture and code quality

**Holds up**

- Business rules sit in `domain/` and are shared by routes, jobs and tests; pipeline requirements, eligibility
  and scoring each exist in exactly one place.
- The outbox is enqueued in the same transaction as the change that causes it, so side effects are never lost
  or orphaned. GHL writes cannot happen from a request handler.
- One vocabulary (`packages/shared`) for both apps, with a test that database enums match it.
- Strict TypeScript with unused-code checks; Biome clean; no TODOs or commented-out code.

**Weaknesses**

- Several page components are large (Customer360 566 lines, Automation 484, Settings 454). They are cohesive
  but would be easier to change split into sub-components per tab.
- Reports compute on request with Prisma queries; fine at the expected scale, but there are no materialized
  aggregates if data grows by orders of magnitude.
- Route files mix query building and presentation in places (reports in particular).

**Fixed in review**: workflow runs were not atomic — a failed action left earlier actions committed, so a retry
could duplicate tasks or notifications. Runs are now all-or-nothing, with a regression test. Two unused GHL
client methods were removed.

## 2. Security engineer

**Holds up**

- Server-side permission on every route, verified by integration tests for role limits, agent scoping,
  workspace isolation, PII masking and secret non-disclosure.
- Session tokens hashed at rest, HTTP-only cookies, Origin-based CSRF check, strict CSP without inline scripts.
- Secrets encrypted with AES-256-GCM; tamper detection tested; logs redact secrets and contact values.
- Webhooks verified (Ed25519 / HMAC-SHA256) with store-once replay protection; tested with forged input.
- Append-only audit and consent enforced in the database, not only in code.

**Weaknesses**

- `trustProxy` is on in staging/production. That is correct behind Caddy, but if the API port were ever
  published directly, clients could spoof `X-Forwarded-For` and evade per-IP rate limits. The Compose file
  only exposes the port internally; keep it that way.
- Owner and Administrator hold the same permissions. Owners are protected from being edited by
  administrators, but there is no separate "break-glass" tier.
- `style-src 'unsafe-inline'` is allowed for chart sizing. Low risk without inline scripts, but not the
  strictest possible CSP.
- No dependency vulnerability scan in CI yet (`pnpm audit` or similar).

## 3. QA / SRE: reliability and operability

**Holds up**

- Tests run against a real Postgres, not mocks, and refuse non-`_test` databases.
- Retries with backoff, dead-letter list with manual retry, worker heartbeat on the Health page.
- Health checks drive Compose start order; migrations run before the new API starts.
- Backups are verified readable when taken; restore takes a safety backup first.

**Weaknesses**

- The Docker images, backup and restore scripts have not been run end to end (Docker daemon unavailable on
  the development machine). CI builds the images, but nothing yet starts the full stack.
- The API tests and the E2E suite share the `_test` database and must not run at the same time.
- No alerting: failures are visible on the Health page and in logs, but nobody is paged.
- No automated accessibility scan or load test.

## 4. Product / UX and accessibility

**Holds up**

- Every page has loading, empty, filtered-empty and error states; numbers that cannot be computed say
  "Not available".
- Blocked actions explain why in plain words (eligibility checks, pipeline requirements).
- Keyboard paths exist for drag-and-drop (Move to…), the command palette follows the ARIA combobox pattern,
  focus rings are visible, reduced motion is respected, status is never colour-only.
- Filters, pagination and the open record are in the URL, so views can be shared and the back button works.

**Weaknesses**

- Visual review covered light mode at desktop width. Dark mode and narrow screens were not reviewed
  screenshot by screenshot.
- Notifications are in-app only; a manager away from the screen will not see an urgent callback.
- There is no onboarding flow; a new workspace relies on the User guide and the integration guide.

## 5. Compliance and risk

**Holds up**

- Contact eligibility is enforced on the server and combines consent per channel and purpose, suppression,
  DNC, service area and contact hours in the customer's own time zone (unknown zone means "cannot confirm").
- Imported GHL contacts and spreadsheet rows are not treated as consent.
- Opt-out cascades and propagates DND to GHL regardless of sync toggles.
- Payments require evidence or a verified processor record; closing a sale never creates one.
- Scoring excludes age and vulnerability proxies, and the factors are visible on each lead.
- No remote access, credential collection or card data handling exists to misuse.

**Weaknesses**

- The software cannot know whether the consent wording on the websites is legally adequate; that is a legal
  review item.
- State-specific rules (for example stricter calling hours or registration requirements in some states) are
  not modelled per state; there is one workspace-wide calling window.
- The GHL integration is unverified against a live account; transaction amount units in particular must be
  confirmed before trusting automatically recorded payments.

## Verdict

Ready for internal testing on staging with GHL writes disabled. Not ready for production customer acquisition
or calling until the blockers in [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) are cleared: live GHL
verification, legal and business review, and a first full-stack run of the Docker deployment including a
restore rehearsal.
