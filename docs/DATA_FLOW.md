# Data flow

Where customer data comes from, where it goes, and what checks it passes on the way.

## Sources of customer data

```
website form ──signed webhook──▶ ┐
staff entry (inbound call) ─────▶ │
GHL contact import / webhook ──▶ ├─▶ Customer + contact methods ─▶ Lead ─▶ Score ─▶ Eligibility
spreadsheet import (dry run) ───▶ │                    │
discovery signal (reviewed) ────▶ ┘                    └─▶ Consent records (evidence, append-only)
```

| Source | Creates | Consent evidence | Notes |
| --- | --- | --- | --- |
| Website form via `POST /webhooks/inquiries/:sourceId` | Lead (origin `customer_inquiry`/`callback_request`), customer | Yes: channel, purpose, consent text, form URL, IP (if sent), time | HMAC-signed; source must be reviewed and active |
| Staff entry (New inquiry) | Lead, customer | Optional, recorded by staff with source `inbound_call`/`written`/`manual` | |
| GHL import / contact webhook | Customer (linked to GHL contact) | None | Not eligible for contact until consent is recorded |
| Spreadsheet import | Leads marked unverified | Only if the importer states a consent basis, recorded as such | Dry run, duplicate detection, per-row errors downloadable |
| Discovery | A review item; links only to an existing customer inquiry or callback lead | — | Nothing is contacted from a discovery signal alone |

## Matching and duplicates

Phones are normalized to E.164 and emails lower-cased. A new record matches existing customers on any
contact value. One match attaches; several matches create a conflict for review; leads from the same person
can be marked duplicate. Nothing merges silently.

## From lead to sale

1. **Score** (transparent factors, versioned rules) helps order the queue. It does not decide eligibility.
2. **Eligibility** is checked on demand (call queue, Call button, bulk assignment, workflow conditions):
   active record, no DNC, not suppressed, contact method present, current consent for the channel, service
   offered, in service area, inside contact hours in the customer's time zone.
3. **Call**: the agent opens the contact in GHL and calls there, then logs the outcome in the CRM. A call
   logged against an ineligible customer is flagged for review.
4. **Pipeline**: opportunity moves are validated server-side against stage requirements and recorded in history.
5. **Payment**: recorded with processor reference and evidence, or confirmed from a GHL transaction lookup.
   Closing a sale never creates one.

## Opt-out

Opt-out (from the CRM, or DND from GHL) in one transaction: sets Do Not Contact, adds a customer-wide
suppression and one for every contact value, records revoked consent for every purpose, cancels open callback
tasks, fires `customer.opted_out`, and (when the opt-out did not come from GHL) queues a DND push to GHL, sent
even if outbound contact sync is off, as soon as writes are enabled. A later
inquiry from a suppressed number stays blocked until an administrator lifts it with a reason.

## To GoHighLevel

Only through the outbox, only when `GHL_WRITES_ENABLED=true` and the relevant sync toggle is on (except DND).
A contact is created in GHL only if the customer made an inquiry or has consent on record.

## Out of the system

| Path | Control |
| --- | --- |
| UI | Permissions per section; contact values masked without `customers.view_pii` |
| Reports CSV/XLSX/PDF | `reports.export`; revenue reports need `revenue.view`; audited |
| Lead export CSV/XLSX | `data.export`; PII only with `customers.view_pii`; filters, count and PII flag recorded |
| Logs | Contact values, secrets and cookies redacted |
| Backups | Full database; encrypt off-host |

## Deletion

Anonymization removes contact data and free text and marks the record Do Not Contact; financial records and
audit history remain. Suppressions remain so the person is not contacted again.
