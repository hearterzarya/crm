# Implementation status

As of 2026-12-05. "Done" means built, wired end to end (UI → API → database), and covered by the tests listed
in [QA.md](QA.md) where noted. "Unverified" means built but not yet proven against the real external system.

## Feature matrix

| # | Section | Status | Evidence / notes |
| --- | --- | --- | --- |
| 1 | Overview dashboard | Done | Metrics from real data with global date range; "Not available" when not computable; E2E page check |
| 2 | Customer discovery | Done | Review states, link only to inquiry/callback leads; no scraping by design |
| 3 | All leads | Done | Filters in URL, drawer, assignment with eligibility gate (integration test), export |
| 4 | Customers (Customer 360) | Done | Contact methods, consent, suppression, opt-out (E2E), notes, timeline, anonymize |
| 5 | Sales pipeline | Done | 11-stage Kanban, drag and "Move to…", server-side requirements (unit + E2E), lost reason (E2E), analytics |
| 6 | Calling activity | Done | Queue with eligibility, call log with outcomes; no dialer by design |
| 7 | Appointments | Done | Week view in business time zone, outcomes, double-booking refused (integration test) |
| 8 | Tasks | Done | Filters, complete, edit |
| 9 | Support tickets | Done | Status/priority/assignee, events, CSAT, remote session recorded as authorization note only |
| 10 | Campaigns and lead sources | Done | Sources with review gate and signing secret, campaigns, spend, cost per inquiry |
| 11 | Automation | Done | 12 triggers, 8 actions, versions, dry-run test, loop and rate protection; no per-action tests yet |
| 12 | Payments | Done | Evidence required (E2E), refunds/chargebacks, verified-only revenue (integration test) |
| 13 | Memberships | Done | Plans and members, renewal-due trigger |
| 14 | Reports and analytics | Done | 13 reports, CSV/XLSX/PDF, revenue reports gated |
| 15 | Import and export | Done | Mapping, dry run, confirm, errors CSV (integration test); lead export audited |
| 16 | Team management | Done | Users, roles, permission editor, unlock, MFA reset |
| 17 | GoHighLevel integration | **Unverified** | Built and tested with stubs; no live location yet |
| 18 | Notifications | Done | Read / read all; links open the record |
| 19 | Audit logs | Done | Filters; append-only enforced by trigger (integration test) |
| 20 | System settings | Done | Business rules, scoring versions, suppressions, conflicts, health, password |
| 21 | Smart Lead Refinery (V2, one-click) | Done; GHL push **Unverified** | One-click upload → refine → download E2E; 18 integration + 24 unit tests; benchmarked to 1M rows with exact results against generator truth, crash recovery and 705 MB peak memory; run on the real 322,677-row file ([LEAD_REFINERY_QA.md](LEAD_REFINERY_QA.md)). GHL duplicate search and workflow list not tested live |

## Platform

| Item | Status |
| --- | --- |
| RBAC, 7 roles, server enforcement | Done (integration tests) |
| Sessions, lockout, TOTP MFA with replay guard | Done (integration + unit tests) |
| Verified GHL webhooks (Ed25519) and signed inquiry intake (HMAC) | Done (tests); GHL delivery unverified live |
| Outbox, retries, dead letter, writes kill-switch | Done (integration tests) |
| OpenAPI document | Done (non-production at `/api/docs`) |
| Lint, typecheck, unit, integration, E2E | Done, all passing |
| CI workflow | Written; not yet run on GitHub (no remote configured) |
| Dockerfile, Compose, Caddy | Written and config-validated; image not built locally (Docker daemon not running) |
| Backup / restore scripts | Written; syntax-checked; not run against a Compose database yet |
| Documentation (23 files) | Done |

## Blockers (need the business, not more code)

1. **GHL credentials**: a Private Integration Token and Location ID to verify the integration, answer the open
   questions in [GHL_API_MATRIX.md](GHL_API_MATRIX.md), and do stage/user mapping.
2. **Legal and business review** before any production acquisition or calling use.
3. **Hosting decision and authorization** to deploy (domain, server). Nothing has been deployed.
4. **Website change**: forms on thewiredwizards.com / everthereit.com must post to the signed inquiry endpoint
   and show the consent wording you choose.
5. **Playwright Chromium download** on the development machine (needs approval); CI downloads it itself.
6. **Docker** daemon on the development machine, to build and run the images locally.
7. **Refinery data source review**: the uploaded 322,677-row file is a Florida business directory with no
   inquiry, service or consent columns. It refines cleanly, but yields no qualified consumer lead, by design. A lead
   list needs a source that records who asked for help and how they agreed to be contacted, and an administrator
   must make the data-source declaration before any lead leaves the system.

## Known limitations

- Single workspace per deployment in practice (the schema is multi-tenant; there is no workspace switcher).
- One GHL location per workspace; Private Integration Token only (no OAuth marketplace app).
- No automated accessibility scan or load test yet.
- Reports are computed on request; very large date ranges on large datasets may be slow (no materialized views).
- Email/SMS notifications to staff are not sent; notifications are in-app only.
