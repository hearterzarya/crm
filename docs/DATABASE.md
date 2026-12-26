# Database

PostgreSQL 15+ (17 in Docker). Schema: `apps/api/prisma/schema.prisma` (50 models). Migrations:
`apps/api/prisma/migrations/`. The Prisma client is generated into `apps/api/src/generated/` (not committed).

## Conventions

- Primary keys are UUIDv7 (time-ordered, index-friendly).
- Every business table carries `workspaceId`, and every query filters on it.
- Timestamps are `timestamptz(3)` in UTC. Display conversion happens in the web app using the workspace time zone.
- Money is integer minor units (`amountMinor`, `valueMinor`) with an explicit currency (USD).
- Enumerations are Postgres enums mirrored by `packages/shared/src/enums.ts`.

## Entity groups

| Group | Tables |
| --- | --- |
| Identity and access | workspaces, users, roles, permissions, role_permissions, user_roles, sessions |
| Configuration | system_settings, saved_views, scoring_rule_sets, service_plans |
| Customers | customers, customer_contact_methods, customer_notes, consent_records, suppression_records |
| Acquisition | leads, lead_scores, lead_sources, campaigns, acquisition_spend, discovery_opportunities |
| Sales | pipelines, pipeline_stages, opportunities, opportunity_stage_history |
| Operations | call_activities, appointments, tasks, support_tickets, ticket_events |
| Revenue | payments, refunds, memberships |
| Automation | workflows, workflow_versions, workflow_executions, notifications |
| Integration | integration_connections, integration_mappings, sync_jobs, sync_conflicts, webhook_events |
| Lead refinery | refinery_uploads, refinery_jobs, refinery_records, refinery_exports, refinery_syncs |
| Platform | outbox_events, import_jobs, import_rows, import_errors, export_jobs, audit_logs, worker_heartbeats |

## Integrity enforced by the database

- **Append-only evidence**: a trigger rejects `UPDATE`/`DELETE` on `audit_logs` and `UPDATE` on
  `consent_records`. Consent changes are new rows; the latest per channel and purpose wins.
- **Check constraints**: appointment ends after it starts; payment, refund and spend amounts are positive;
  opportunity value is not negative; CSAT is 1–5; a suppression targets a customer or a value; a lifted
  suppression records who lifted it and why.
- **One active scoring rule set** per workspace (partial unique index).
- **Idempotency**: `webhook_events (provider, eventKey)` is unique, so a redelivered webhook is stored once;
  `outbox_events.dedupeKey` is unique, so scheduled and repeated jobs are enqueued once.
- **Search**: trigram GIN indexes on customer name and contact values (`pg_trgm`).

## Sensitive data

| Data | Handling |
| --- | --- |
| Passwords | scrypt (N=2^17, r=8, p=1), per-user salt; parameters stored with the hash |
| TOTP secrets, GHL token, inquiry-source signing secrets | AES-256-GCM with `ENCRYPTION_KEY` |
| Session tokens | Only a SHA-256 hash is stored |
| Phone numbers | Normalized to E.164 for matching; shown formatted |
| Refinery uploads and exports | Files on disk, AES-256-GCM with a per-file key wrapped by `ENCRYPTION_KEY`; deletion destroys the key (crypto-shredding). Sensitive source columns (age, health, income, …) are never stored |
| Card data, bank passwords, payment codes | Never collected; no column exists for them |

## Retention

- Completed jobs are deleted 30 days after processing; expired or revoked sessions after 7 days.
- Refinery: uploads are shredded and records deleted `REFINERY_RETENTION_DAYS` (14) after the job finishes;
  exports expire after 24 hours. The job keeps its funnel and audit trail. See [LEAD_REFINERY.md](LEAD_REFINERY.md).
- Audit logs and consent records are kept indefinitely (append-only).
- **Anonymization** (`POST /customers/:id/anonymize`, requires typing ANONYMIZE): removes contact methods and
  notes, blanks free-text fields on leads and tickets, replaces the name, sets Do Not Contact. Financial records
  and the audit trail remain, as bookkeeping and compliance require.

## Migrations

| Migration | Change |
| --- | --- |
| `20261205082816_init` | Full schema, constraints, triggers, trigram indexes |
| `20261205120000_source_ingest_and_heartbeats` | Signed inquiry ingestion per source; worker heartbeats |
| `20261205150000_totp_replay_guard` | `mfaLastStep` so a TOTP code cannot be used twice |

Development: `pnpm db:migrate` (creates and applies). Production: the `migrate` container runs
`prisma migrate deploy` before the API starts. Never edit a migration that has been applied anywhere.

## Backups

`scripts/backup.sh` (custom-format `pg_dump`, verified with `pg_restore --list`, 14-day local retention) and
`scripts/restore.sh` (takes a safety backup first). See [DEPLOYMENT.md](DEPLOYMENT.md) and [ROLLBACK.md](ROLLBACK.md).
