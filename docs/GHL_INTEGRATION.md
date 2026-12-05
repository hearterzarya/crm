# GoHighLevel integration

GoHighLevel stays the system for calling, SMS, email and calendars. The CRM syncs contacts and opportunities
with one GHL location, receives GHL webhooks, and confirms payments from GHL's transaction records.

> **Not yet verified against a live location.** The client, mapping, sync and webhook code are covered by
> unit and integration tests with recorded response shapes, but no test has run with real credentials. Treat
> the integration as unproven until the steps in "Going live" are done. See [GHL_API_MATRIX.md](GHL_API_MATRIX.md)
> for which details come from public documentation and which are unverified.

## Authentication

A **Private Integration Token** for the location (Settings → Private Integrations in GHL), with these scopes:
`locations.readonly`, `locations/customFields.readonly`, `contacts.readonly`, `contacts.write`,
`opportunities.readonly`, `opportunities.write`, `users.readonly`, `calendars.readonly`,
`payments/transactions.readonly`.

The token is entered once in **GoHighLevel integration → Connection**. It is encrypted with AES-256-GCM using
`ENCRYPTION_KEY`, never returned by the API, never logged, and only used by the worker and the connection test.
"Remove token" deletes it. Rotating `ENCRYPTION_KEY` makes the stored token unreadable; enter it again.

## Setup, in order

1. **Connection**: paste the token and the Location ID, save, then **Test connection**. The test reads the
   location and probes each read scope, showing pass/fail with GHL's own message. Write scopes cannot be proven
   without writing, so they are reported as "not tested".
2. **Sync settings → Pipeline**: choose the GHL pipeline (listed live from the location).
3. **Stage mapping**: map each of the 11 CRM stages to a GHL stage from that pipeline. Unmapped stages are not
   pushed. No stage ID is ever guessed or hard-coded.
4. **User mapping**: map CRM users to GHL users (listed live) so assigned owners carry over.
5. **Calendar** (optional): the GHL calendar to link appointments to.
6. **Import contacts**: a background job pages through GHL contacts and links or creates customers.
7. **Outbound toggles**: enable pushing contacts and/or opportunities. They still stay held until the server
   has `GHL_WRITES_ENABLED=true`.
8. **Webhooks**: point the location's webhook (Marketplace app or workflow webhook) at the URL shown on the
   Webhooks tab: `https://<host>/api/v1/webhooks/ghl`.

## Data flow

| Direction | What | How |
| --- | --- | --- |
| GHL → CRM | Contacts | Import job (cursor-paged `POST /contacts/search`), contact webhooks, reconciliation every 6 hours |
| GHL → CRM | DND | A DND contact in GHL opts the customer out in the CRM (suppression + Do Not Contact) |
| GHL → CRM | Opportunity stage/status | Webhooks for opportunities already linked; stage mapped back through the stage mapping; won/lost/abandoned close the CRM opportunity |
| GHL → CRM | Payments | Payment webhooks only queue a lookup; a payment is recorded only from `GET /payments/transactions` with a paid status |
| CRM → GHL | Contacts | Outbox job `ghl.contact.push` (create or update; opt-out pushes DND) |
| CRM → GHL | Opportunities | Outbox job `ghl.opportunity.push` using the mapped pipeline, stage and user |
| CRM → GHL | Tags | Customer tags (including those added by the `add_tag` workflow action) go with each contact push |

### Matching and duplicates

A GHL contact is matched by its existing mapping first, then by normalized phone (E.164) or lower-cased email.
One match links; no match creates a customer (contacts with neither phone nor email are skipped); **more than
one match creates a sync conflict** for a person to resolve in Settings → Conflicts. Nothing is merged
automatically. An imported customer has no consent record, so the CRM treats them as not eligible for contact
until staff record consent: importing from GHL is not evidence of permission to call.

### Stage moves from GHL

Moves that originate in GHL are applied without the CRM's stage requirements (GHL is the source of truth for
that change) and are recorded in the opportunity history with source `ghl`. A close as lost from GHL records
the reason "Closed in GoHighLevel".

## Reliability

- Writes run in the worker from the outbox, enqueued in the same transaction as the CRM change.
- Retries with exponential backoff and jitter (max 8 s between attempts) for timeouts, network errors, 5xx and
  429. `POST` requests are retried only when GHL rejected them before processing (429), so creates are not
  duplicated.
- The client tracks GHL's burst headers and backs off before hitting the limit; when the daily limit is
  exhausted, jobs wait until the reset GHL reports.
- Jobs that fail permanently (401, 403, 404, 400) or exhaust 8 attempts move to the dead-letter list on the Jobs
  tab, where they can be retried after the cause is fixed.
- Webhooks are stored once per event key (GHL's `webhookId`, or a hash of the body) before acknowledgement and processed idempotently; an event can be
  reprocessed from the Webhooks tab.

## Calling

The CRM does not place calls and does not use any GHL calling endpoint (there is no documented one for this
purpose). The **Call** button runs the eligibility check; if eligible it links to the contact in GHL, where the
agent calls. The agent logs the outcome back in the CRM.

## Going live

1. Create the Private Integration Token with the scopes above. Do not paste it into chat, tickets or docs.
2. In staging (with `GHL_WRITES_ENABLED=false`): connect, run the connection test, map stages and users, import
   contacts, and review the conflicts list.
3. Trigger a test webhook and confirm it appears as verified on the Webhooks tab.
4. Confirm a known test transaction is recorded with the right amount (see the open question on amount units
   in [GHL_API_MATRIX.md](GHL_API_MATRIX.md)).
5. Get business and legal sign-off, then set `GHL_WRITES_ENABLED=true` in production and enable the outbound
   toggles. Watch the Jobs tab for the first day.
