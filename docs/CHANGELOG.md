# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Dates are UTC. Migrations are listed with each
release; none so far is backward incompatible.

## [0.1.0] — 2026-12-05

First complete build, for internal testing. Not deployed.

### Added

- Monorepo: Fastify API and worker, React web app, shared package.
- All 20 sections from the specification, filtered by permission (see [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)).
- Authentication with scrypt passwords, lockout, TOTP MFA with replay guard, revocable sessions.
- RBAC with 7 roles and an editable permission matrix; server-side enforcement on every route.
- Consent records, suppression list, opt-out cascade, contact eligibility checks including contact hours in the
  customer's time zone.
- Transparent, versioned lead scoring that excludes age and vulnerability proxies.
- 11-stage pipeline with cumulative stage requirements; Closed Won never creates a payment.
- Verified-only payments, refunds and chargebacks; memberships and service plans.
- Internal automation engine with versions, dry-run tests, loop and rate protection, global pause.
- GoHighLevel API v2 integration: connection test, live pipeline/user/calendar mapping, contact import and
  reconciliation, outbound contact/opportunity push through an outbox, Ed25519-verified webhooks, payment
  verification from transactions. Writes disabled by default.
- Signed inquiry intake for website forms with consent evidence and replay protection.
- Imports with dry run and per-row errors; reports with CSV, XLSX and PDF export.
- Append-only audit log and consent history enforced by database triggers.
- Docker Compose deployment with Caddy TLS, backup and restore scripts, GitHub Actions CI.
- Unit, integration and Playwright E2E suites; Biome lint; documentation set.

### Migrations

- `20261205082816_init`
- `20261205120000_source_ingest_and_heartbeats`
- `20261205150000_totp_replay_guard`

### Fixed during final review

- Customer tags added after a contact was first linked to GHL were never pushed; they now go with each
  contact update, and a tag change counts as a change for the skip-if-unchanged check.
- Automation runs are now all-or-nothing: when one action fails, the actions before it are rolled back, so
  retrying a failed run cannot create duplicate tasks or notifications.
- Removed two unused GHL client methods.
- Command palette results use the ARIA listbox/option pattern without nested buttons.
