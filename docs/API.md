# API

REST over JSON at `/api/v1`. The OpenAPI 3 document is generated from the same zod schemas that validate
requests; outside production it is browsable at `/api/docs` (JSON at `/api/docs/json`). It is not served in
production.

## Conventions

- **Authentication**: session cookie set by `POST /auth/login` (and `POST /auth/mfa/verify` when MFA applies).
  Cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` in staging and production. No bearer tokens.
- **CSRF**: every `POST`/`PUT`/`PATCH`/`DELETE` must carry an `Origin` equal to `APP_ORIGIN` (or, without an
  Origin header, `Sec-Fetch-Site: same-origin`). Signed webhooks are exempt and verified by signature instead.
- **Authorization**: each route lists the permissions that allow it ("any of"). Some handlers narrow results
  further, for example agents with `leads.view_assigned` see only their own leads.
- **Validation**: zod; failures return `422 validation_failed` with `details.fields` keyed by input path.
- **Lists**: `?page=1&pageSize=25&sort=<field>&dir=asc|desc` (pageSize up to 100) return `{ items, total, page, pageSize }`.
- **Dates**: ISO 8601 with offset. Ranges are `from` inclusive, `to` exclusive.
- **Money**: integer cents (`amountMinor`, `valueMinor`).
- **Rate limits**: 600 requests per minute per IP; 10 per minute for sign-in and MFA verification; 5 per minute for password change.
- **Request IDs**: every response includes `requestId` in errors and the `x-request-id` header; quote it when
  reporting a problem.

## Errors

```json
{ "error": { "code": "transition_blocked", "message": "Schedule an appointment first", "details": { "reasons": ["…"] } }, "requestId": "…" }
```

| Code | HTTP | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | Malformed request |
| `unauthenticated` | 401 | No valid session, or wrong credentials (always the same generic message) |
| `mfa_required` | 401 | Password accepted; an authenticator code is needed |
| `forbidden` | 403 | Signed in but lacks the permission, or cross-origin write |
| `not_found` | 404 | Missing, or in another workspace |
| `conflict` / `version_conflict` | 409 | Duplicate, or the record changed since it was read |
| `validation_failed` | 422 | Input failed validation |
| `not_eligible` | 422 | Contact eligibility check failed (reasons included) |
| `transition_blocked` | 422 | Pipeline or status change not allowed yet (reasons included) |
| `rate_limited` | 429 | Too many requests |
| `integration_error` | 502 | GoHighLevel returned an error |
| `unavailable` | 503 | Dependency down |
| `internal` | 500 | Unexpected; logged with the request ID |

## Webhooks the CRM receives

| Endpoint | Verification |
| --- | --- |
| `POST /webhooks/ghl` | Ed25519 signature in `X-GHL-Signature` over the raw body, against GHL's published public keys (`GHL_WEBHOOK_PUBLIC_KEYS` overrides). Unsigned or invalid → 401. Stored once per event key, processed by the worker. |
| `POST /webhooks/inquiries/:sourceId` | `X-Everthere-Signature: hex(HMAC-SHA256(secret, raw body))` with the per-source secret shown once in Campaigns and lead sources. Each exact body is accepted once (replay guard). The source must be reviewed and active. |

## Routes

Generated from the route registrations; the 25 refinery routes were added with the Smart Lead Refinery (V2 replaced the preview route with the declaration route). "signed in" means any authenticated user; the handler
scopes results to that user or workspace.

### ghl-webhooks

| Method | Path | Requires |
| --- | --- | --- |
| POST | `/webhooks/ghl` | signature |

### admin

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/users` | users.manage |
| POST | `/users` | users.manage |
| PATCH | `/users/:id` | users.manage |
| POST | `/users/:id/reset-mfa` | users.manage |
| POST | `/users/:id/unlock` | users.manage |
| GET | `/roles` | users.manage |
| PUT | `/roles/:id/permissions` | users.manage |
| GET | `/settings/business` | dashboard.view |
| PUT | `/settings/business` | settings.manage |
| GET | `/settings/scoring` | leads.view_all or settings.manage |
| PUT | `/settings/scoring` | settings.manage |
| GET | `/audit-logs` | audit.view |
| GET | `/notifications` | signed in |
| POST | `/notifications/:id/read` | signed in |
| POST | `/notifications/read-all` | signed in |
| GET | `/search` | signed in |
| GET | `/views` | signed in |
| POST | `/views` | signed in |
| DELETE | `/views/:id` | signed in |
| GET | `/health/details` | integrations.view or settings.manage |
| GET | `/health` | public |

### auth

| Method | Path | Requires |
| --- | --- | --- |
| POST | `/auth/login` | public |
| GET | `/auth/me` | signed in |
| POST | `/auth/logout` | signed in |
| POST | `/auth/mfa/setup` | signed in |
| POST | `/auth/mfa/enable` | signed in |
| POST | `/auth/mfa/verify` | signed in |
| POST | `/auth/password` | signed in |

### customers

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/customers` | customers.view |
| GET | `/customers/:id` | customers.view |
| GET | `/customers/:id/timeline` | customers.view |
| PATCH | `/customers/:id` | customers.edit |
| POST | `/customers/:id/contact-methods` | customers.edit |
| POST | `/customers/:id/contact-methods/:methodId/verify` | customers.edit |
| POST | `/customers/:id/consents` | consent.record |
| POST | `/customers/:id/opt-out` | suppression.add |
| POST | `/customers/:id/notes` | customers.edit or leads.edit or tickets.edit |
| POST | `/customers/:id/anonymize` | customers.delete |
| GET | `/suppressions` | suppression.add or suppression.lift |
| POST | `/suppressions` | suppression.add |
| POST | `/suppressions/:id/lift` | suppression.lift |
| GET | `/conflicts` | leads.view_all or integrations.manage |
| POST | `/conflicts/:id/resolve` | leads.edit or integrations.manage |

### dashboard

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/dashboard` | dashboard.view |

### imports

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/imports` | data.import |
| GET | `/imports/fields` | data.import |
| POST | `/imports` | data.import |
| GET | `/imports/:id` | data.import |
| PUT | `/imports/:id/mapping` | data.import |
| POST | `/imports/:id/confirm` | data.import |
| POST | `/imports/:id/cancel` | data.import |
| GET | `/imports/:id/errors.csv` | data.import |

### integrations

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/integrations/ghl` | integrations.view |
| PUT | `/integrations/ghl` | integrations.manage |
| DELETE | `/integrations/ghl/token` | integrations.manage |
| POST | `/integrations/ghl/disconnect` | integrations.manage |
| POST | `/integrations/ghl/test` | integrations.manage |
| GET | `/integrations/ghl/pipelines` | integrations.manage |
| GET | `/integrations/ghl/users` | integrations.manage |
| GET | `/integrations/ghl/calendars` | integrations.manage |
| GET | `/integrations/ghl/custom-fields` | integrations.manage |
| PUT | `/integrations/ghl/settings` | integrations.manage |
| POST | `/integrations/ghl/import` | integrations.manage |
| POST | `/integrations/ghl/sync` | integrations.manage |
| GET | `/integrations/ghl/sync-jobs` | integrations.view |
| POST | `/integrations/sync-jobs/:id/cancel` | integrations.manage |
| GET | `/jobs` | integrations.view |
| POST | `/jobs/:id/retry` | integrations.manage |
| GET | `/integrations/ghl/webhooks` | integrations.view |
| POST | `/integrations/ghl/webhooks/:id/reprocess` | integrations.manage |

### leads

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/leads` | leads.view_all or leads.view_assigned |
| POST | `/leads` | leads.edit |
| GET | `/leads/:id` | leads.view_all or leads.view_assigned |
| PATCH | `/leads/:id` | leads.edit |
| POST | `/leads/assign` | leads.assign |
| POST | `/leads/:id/notes` | leads.edit |
| POST | `/leads/:id/mark-duplicate` | leads.edit |
| GET | `/leads/:id/duplicates` | leads.view_all |

### operations

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/calls` | calls.view |
| GET | `/calls/queue` | calls.log |
| POST | `/calls/check` | calls.log |
| POST | `/calls` | calls.log |
| GET | `/appointments` | appointments.view |
| POST | `/appointments` | appointments.edit |
| PATCH | `/appointments/:id` | appointments.edit |
| GET | `/tasks` | tasks.view |
| POST | `/tasks` | tasks.edit |
| PATCH | `/tasks/:id` | tasks.edit |
| GET | `/agents` | appointments.view or leads.assign or tasks.edit or tickets.edit |

### pipeline

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/pipelines` | pipeline.view |
| GET | `/opportunities` | pipeline.view |
| POST | `/opportunities` | pipeline.edit |
| GET | `/opportunities/:id` | pipeline.view |
| PATCH | `/opportunities/:id` | pipeline.edit |
| POST | `/opportunities/:id/move` | pipeline.edit |
| GET | `/pipelines/analytics` | pipeline.view |

### refinery

Smart Lead Refinery; see [LEAD_REFINERY.md](LEAD_REFINERY.md). `POST /refinery/uploads` is multipart and
streams to encrypted storage (limit `REFINERY_MAX_BYTES`). `POST /refinery/jobs` needs only `uploadId`;
`sheets`, `mapping` and `rules` are optional overrides of the automatic choices. `POST /refinery/jobs/:id/declaration`
takes `{ provenance, attested: true }` once per run; the qualified export and the GoHighLevel sync return 409 until
it is made. Export kinds: `refined`, `qualified`, `summary`, `review`, `quality`.

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/refinery/meta` | refinery.view |
| PUT | `/refinery/rules` | refinery.manage |
| GET | `/refinery/uploads` | refinery.view |
| POST | `/refinery/uploads` | refinery.manage |
| GET | `/refinery/uploads/:id` | refinery.view |
| DELETE | `/refinery/uploads/:id` | refinery.manage |
| GET | `/refinery/jobs` | refinery.view |
| POST | `/refinery/jobs` | refinery.manage |
| GET | `/refinery/jobs/:id` | refinery.view |
| POST | `/refinery/jobs/:id/declaration` | refinery.manage |
| POST | `/refinery/jobs/:id/cancel` | refinery.manage |
| POST | `/refinery/jobs/:id/resume` | refinery.manage |
| POST | `/refinery/jobs/:id/refinalize` | refinery.manage |
| DELETE | `/refinery/jobs/:id` | refinery.manage |
| GET | `/refinery/jobs/:id/records` | refinery.view (contact details masked without customers.view_pii) |
| GET | `/refinery/jobs/:id/records/:row` | refinery.view |
| POST | `/refinery/jobs/:id/review/classification` | refinery.manage |
| POST | `/refinery/jobs/:id/review/authorization` | refinery.manage |
| GET | `/refinery/exports` | refinery.export |
| POST | `/refinery/jobs/:id/exports` | refinery.export (+ customers.view_pii for the refined database and qualified leads) |
| GET | `/refinery/exports/:id/download` | refinery.export (+ customers.view_pii for the refined database and qualified leads) |
| GET | `/refinery/jobs/:id/ghl/preview` | refinery.sync |
| POST | `/refinery/jobs/:id/ghl/sync` | refinery.sync |
| GET | `/refinery/syncs` | refinery.view |
| POST | `/refinery/syncs/:id/retry` | refinery.sync |

### reports

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/reports` | reports.view |
| GET | `/reports/:key` | reports.view |
| GET | `/exports/leads` | data.export |

### revenue

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/service-plans` | payments.view or memberships.view |
| POST | `/service-plans` | memberships.edit |
| PATCH | `/service-plans/:id` | memberships.edit |
| GET | `/payments` | payments.view |
| POST | `/payments` | payments.edit |
| POST | `/payments/:id/status` | payments.edit |
| POST | `/payments/:id/refunds` | payments.edit |
| GET | `/memberships` | memberships.view |
| POST | `/memberships` | memberships.edit |
| PATCH | `/memberships/:id` | memberships.edit |

### sources

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/sources` | campaigns.view or discovery.view |
| POST | `/sources` | campaigns.edit |
| PATCH | `/sources/:id` | campaigns.edit |
| POST | `/sources/:id/ingest-secret` | integrations.manage |
| GET | `/campaigns` | campaigns.view |
| POST | `/campaigns` | campaigns.edit |
| PATCH | `/campaigns/:id` | campaigns.edit |
| GET | `/spend` | campaigns.view |
| POST | `/spend` | campaigns.edit |
| DELETE | `/spend/:id` | campaigns.edit |
| GET | `/discovery` | discovery.view |
| POST | `/discovery` | discovery.review |
| POST | `/discovery/:id/review` | discovery.review |
| POST | `/discovery/:id/link` | discovery.review |
| POST | `/webhooks/inquiries/:sourceId` | signature |

### tickets

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/tickets` | tickets.view |
| POST | `/tickets` | tickets.edit |
| GET | `/tickets/:id` | tickets.view |
| PATCH | `/tickets/:id` | tickets.edit |
| POST | `/tickets/:id/notes` | tickets.edit |

### workflows

| Method | Path | Requires |
| --- | --- | --- |
| GET | `/workflows` | workflows.view |
| POST | `/workflows` | workflows.edit |
| GET | `/workflows/:id` | workflows.view |
| PUT | `/workflows/:id` | workflows.edit |
| POST | `/workflows/:id/publish` | workflows.edit |
| POST | `/workflows/:id/status` | workflows.edit |
| POST | `/workflows/:id/test` | workflows.edit |
| POST | `/workflow-executions/:id/retry` | workflows.edit |
