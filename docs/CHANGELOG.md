# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Dates are UTC. Migrations are listed with each
release; none so far is backward incompatible.

## [Unreleased]

### Added

- **Smart Lead Refinery** (Data Intelligence): streaming CSV/XLSX ingestion of multi-sheet databases (tested to
  1,000,000 rows), 22-field mapping with synonyms and content detection, consumer/business/organization/unknown
  classification from explicit evidence, duplicate, CRM and suppression matching, provenance quarantine,
  transparent 100-point scoring without age or vulnerability inputs, top-N selection that is never padded,
  record-type and authorization reviews, background XLSX/CSV exports (formula-safe, encrypted, audited, 24-hour
  expiry), and approved, write-gated GoHighLevel contact creation with duplicate check. Checkpointed batches with
  cancel, resume and crash recovery. See [LEAD_REFINERY.md](LEAD_REFINERY.md) and
  [LEAD_REFINERY_QA.md](LEAD_REFINERY_QA.md).
- Permissions `refinery.view`, `refinery.manage`, `refinery.export`, `refinery.sync` (Owner and Administrator by
  default).
- Settings `REFINERY_MAX_BYTES`, `REFINERY_STORAGE_DIR`, `REFINERY_RETENTION_DAYS`; Compose `refinery` volume shared
  by API and worker; Caddy allows 320 MB on the upload path only.

### Changed

- **Smart Lead Refinery V2, one click:** upload, then **Refine database**. Automatic analysis of every row:
  - header-row detection
  - column profiles: type, fill, formats, duplicate and combined columns
  - confident auto-mapping, with camelCase headers
  - ambiguous columns left unmapped as suggestions

  The run splits into two engines:
  - **Refinement** always completes: name, address, ZIP/state and website cleaning, exact-row duplicates, empty
    records.
  - **Qualification** reports missing evidence per requirement instead of failing.

  Five result files are produced automatically: `Refined_Database`, `Qualified_Leads`, `Processing_Report`,
  `Review_Summary` and `Data_Quality_Report`. The data-source declaration moved after the run and is required only
  for the qualified file and GoHighLevel push (`POST /refinery/jobs/:id/declaration`). The 4-screen wizard became
  upload → analysis → refine, with an optional Advanced settings panel. `POST /refinery/preview` was removed.
- Classification reads directory evidence:
  - a company name with a company website or company email domain makes a business
  - placeholder categories such as "All" are ignored
  - plural organization words count

### Fixed

- Refined database export left out every record without a duplicate kind (SQL `NOT (NULL = 'exact')`), caught by
  the V2 integration test before release.
- Finalize could take hours after a resumed run: a skewed row estimate made Postgres pick a nested loop for the
  duplicates update (6.3 h at 322,677 rows). The bulk finalize statements now run with nested loops turned off.
- Finalize statements and ingest batch commits no longer use Prisma batch transactions, which expire after 5 s
  (P2028 at 322,677 rows); they use interactive transactions with long timeouts.
- Writing `Refined_Database.xlsx` held the whole worksheet in memory until the end (1.8 GB peak at a million rows);
  the writer now waits for the zip writer between pages.
- Column analysis no longer reports a "Last, First" or address format on a column that is not mapped to a name or
  address field.

### Migrations

- `20261206090000_refinery_autonomous`: makes `refinery_jobs.provenance` nullable, adds `attestedAt` and
  `attestedById`, and adds `refinery_records.address`, `website` and `rowHash` with an index on
  `(jobId, rowHash)`. Additive.
- `20261205195834_lead_refinery`: five `refinery_*` tables and the four permissions, granted to existing Owner and
  Administrator roles. Additive only.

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
