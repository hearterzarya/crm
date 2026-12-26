# Security

How the CRM protects consumer data and the business's GHL account, and what operators must do themselves.
Report a suspected vulnerability privately to the workspace owner; do not open a public issue.

## Threat model (summary)

| Asset | Main threats | Controls |
| --- | --- | --- |
| Customer personal data (names, phones, emails, notes) | Over-broad staff access, account takeover, data export abuse, log leakage | RBAC on every route, MFA for privileged roles, export permission + audit, log redaction |
| GHL Private Integration Token | Theft from DB, browser, logs or backups | AES-256-GCM at rest, write-only API, never sent to the browser or logs, key outside the DB |
| Consent and audit evidence | Tampering to hide a contact made without permission | Database triggers make both append-only |
| Payment records | Fabricated "paid" records | Payments need processor reference + evidence, or a verified GHL transaction; webhooks never count as proof |
| Inbound webhooks | Forgery, replay | Ed25519 (GHL) / HMAC-SHA256 (inquiry sources), store-once event keys |

## Authentication

- Passwords: at least 12 characters with letters and a number; scrypt (N=2^17, r=8, p=1).
- Sign-in errors are generic ("Email or password is incorrect") whether or not the account exists.
- Five failed attempts lock the account for 15 minutes; an administrator can unlock it. Sign-in is also rate
  limited to 10 per minute per IP.
- TOTP MFA (RFC 6238, 30-second step, ±1 step drift). A code is accepted once (`mfaLastStep` replay guard).
  Owners and administrators must enrol when `MFA_REQUIRED_FOR_PRIVILEGED=true` (the default). Administrators can
  reset another user's MFA, which is audited.
- Sessions: random token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` in staging/production); only its
  SHA-256 hash is stored. 60-minute idle and 12-hour absolute timeouts (configurable). Password change,
  disabling a user and sign-out revoke sessions.

## Authorization

- 7 system roles (Owner, Administrator, Sales manager, Sales agent, Support agent, Marketing manager, Read-only)
  over a catalogue of named permissions in `packages/shared/src/permissions.ts`. Administrators can edit
  non-owner roles; the Owner role is locked.
- Every route checks permissions server-side; records outside the user's workspace return 404. Agents with
  `leads.view_assigned` only see their own leads. PII visibility (`customers.view_pii`) and revenue
  (`revenue.view`) are separate permissions; without them values are masked or the report is refused.

## Web protections

- CSRF: `Origin` must equal `APP_ORIGIN` on every state-changing request, plus `SameSite=Lax` cookies.
- Content Security Policy: `default-src 'self'`, no inline scripts, `frame-ancestors 'none'`, `object-src 'none'`.
  Inline styles are allowed (used for chart sizing).
- HSTS (one year, subdomains) in production; Caddy terminates TLS with automatic certificates.
- The browser stores no tokens. `localStorage` holds only the theme and table column preferences.

## Secrets

- `.env` is git-ignored and Docker-ignored; `.env.example` contains no real values.
- `ENCRYPTION_KEY` (32 bytes) encrypts the GHL token, TOTP secrets and inquiry-source secrets. Keep it in a
  secrets manager, separate from database backups. Losing it means re-entering the GHL token and re-enrolling MFA.
- Logs redact authorization headers, cookies, and any `password`, `token`, `secret`, `phone` and `email` fields.
- CI uses a throwaway Postgres and a per-run random `ENCRYPTION_KEY`; no real credentials exist in CI.

## Data protection

- No card numbers, security codes, bank passwords or payment authentication codes are collected; there is no
  field for them.
- No remote-access, unattended-access or credential-collection feature. Remote support sessions are recorded
  only as "customer authorized" with a note.
- Scoring never uses age, retirement status, technical inexperience or perceived vulnerability.
- Anonymization removes contact data and free text while keeping financial and audit records.
- Smart Lead Refinery ([LEAD_REFINERY.md](LEAD_REFINERY.md)): uploaded databases and exports are encrypted at
  rest with per-file keys and crypto-shredded on deletion or after `REFINERY_RETENTION_DAYS`; sensitive columns
  cannot be mapped or stored; no data is sent to external AI models; cell values never appear in logs or job
  errors; a phone number or email is never treated as consent, records without documented permission are
  quarantined, and Do Not Contact cannot be overridden in review; personal data is masked without
  `customers.view_pii`.
- Exports require `data.export` or `reports.export` and are audited. Lead exports also record the filters,
  row count and whether personal data was included (`export_jobs`).

## Safety switches

- `GHL_WRITES_ENABLED=false` (default) holds every outbound GHL write, including refinery pushes, which also
  need explicit approval with attestations and never start calls, messages or workflows.
- Tests refuse any database whose name does not end in `_test`; demo seeding refuses staging and production.
- Automation can be paused workspace-wide from System settings.

## Operator responsibilities

- Keep the server patched; rebuild images monthly for base-image security updates.
- Restrict SSH and the Docker host; only Caddy publishes ports.
- Store backups encrypted off-host; test a restore quarterly ([ROLLBACK.md](ROLLBACK.md)).
- Review the audit log for exports and permission changes.
- Rotate the GHL token if anyone who saw it leaves, and whenever GHL reports suspicious use.

## Compliance note

These controls support TCPA, state telemarketing and privacy obligations (consent evidence, suppression,
contact-hour checks, opt-out propagation to GHL). They do not guarantee compliance; legal review is required
before production acquisition or calling use.
