# GoHighLevel API matrix

Every GHL endpoint the CRM calls, as implemented in `apps/api/src/integrations/ghl/client.ts`. Base URL
`https://services.leadconnectorhq.com` (override with `GHL_API_BASE_URL`), header
`Authorization: Bearer <Private Integration Token>`, `Accept: application/json`, and a `Version` header.

"Source" says where the detail comes from: **Docs** = GHL's public API v2 documentation / OpenAPI files;
**Unverified** = not fully specified publicly and not yet confirmed against a live location. Nothing in this
table has been exercised with real credentials yet.

| Purpose | Method and path | Scope | Version | Used by | Source |
| --- | --- | --- | --- | --- | --- |
| Read location (connection test, time zone, company ID) | `GET /locations/{locationId}` | locations.readonly | 2021-07-28 | Connection test | Docs |
| List contact custom fields | `GET /locations/{locationId}/customFields?model=contact` | locations/customFields.readonly | 2021-07-28 | Connection test, custom field mapping | Docs (verified live) |
| Search contacts (import, reconcile) | `POST /contacts/search` with `locationId`, `pageLimit`, `searchAfter` or `page` | contacts.readonly | 2021-07-28 | Import and reconcile jobs, connection test | Docs (verified live with `searchAfter`) |
| Get single contact | `GET /contacts/{contactId}` | contacts.readonly | 2021-07-28 | Linking contact on opportunity/call sync | Docs (verified live) |
| Create contact | `POST /contacts/` | contacts.write | 2021-07-28 | `ghl.contact.push` | Docs |
| Update contact (incl. DND) | `PUT /contacts/{contactId}` | contacts.write | 2021-07-28 | `ghl.contact.push`, opt-out | Docs |
| Add tags | `POST /contacts/{contactId}/tags` | contacts.write | 2021-07-28 | `ghl.contact.push` (customer tags, additive) | Docs |
| List pipelines and stages | `GET /opportunities/pipelines?locationId=` | opportunities.readonly | 2021-07-28 | Stage mapping UI, connection test | Docs (verified live) |
| Search opportunities (sync) | `GET /opportunities/search?location_id=&limit=&startAfter=&startAfterId=` | opportunities.readonly | 2021-07-28 | Opportunity read-only sync | Docs (verified live) |
| Create opportunity | `POST /opportunities/` | opportunities.write | 2021-07-28 | `ghl.opportunity.push` | Docs |
| Update opportunity | `PUT /opportunities/{id}` | opportunities.write | 2021-07-28 | `ghl.opportunity.push` | Docs |
| Search users | `GET /users/search?companyId=&locationId=` | users.readonly | 2021-07-28 | User mapping UI | Docs (verified live) |
| List calendars | `GET /calendars/?locationId=` | calendars.readonly | **2021-04-15** | Calendar setting | Docs (verified live) |
| Export call messages | `GET /conversations/messages/export?locationId=&channel=Call&limit=&cursor=` | conversations/message.readonly | **2021-04-15** | Call activity sync, connection test | Docs (verified live) |
| Find duplicate contact | `GET /contacts/search/duplicate?locationId=&number=&email=` | contacts.readonly | 2021-07-28 | Refinery push: skip contacts that already exist | Docs; **Unverified** live |
| List workflows | `GET /workflows/?locationId=` | workflows.readonly | 2021-07-28 | Refinery push preview: show published workflows before approval | Docs; **Unverified** live |
| List transactions | `GET /payments/transactions?altId=&altType=location&contactId=` | payments/transactions.readonly | 2021-07-28 | `ghl.payment.verify` | Docs (verified live); amount units **Unverified** |

## Webhooks received

| Event types | Handling | Source |
| --- | --- | --- |
| `ContactCreate`, `ContactUpdate`, `ContactDndUpdate`, `ContactTagUpdate` | Link/create/update customer; DND opts out | Docs |
| `OpportunityCreate`, `OpportunityUpdate`, `OpportunityStageUpdate`, `OpportunityStatusUpdate`, `OpportunityMonetaryValueUpdate` | Move linked opportunity via stage mapping | Docs |
| `InvoicePaid`, `InvoicePartiallyPaid`, `OrderCreate`, `OrderStatusUpdate` | Queue a transaction lookup only | Docs |
| Anything else | Stored and marked ignored | — |

Signature: Ed25519 over the raw body, base64 in `X-GHL-Signature`, verified against the public keys published
in GHL's webhook guide (both the current key and the announced replacement are built in; override with
`GHL_WEBHOOK_PUBLIC_KEYS`). Source: Docs. The legacy RSA `x-wh-signature` header is not accepted.

## Rate limits

GHL documents a burst limit per 10 seconds and a daily limit per location, reported in
`X-RateLimit-Remaining`, `X-RateLimit-Interval-Milliseconds`, `X-RateLimit-Daily-Remaining` and related headers.
The client reads these, slows down before the burst limit, and stops until the reset when the daily limit is
exhausted. Exact limits depend on the account plan.

## Open questions to settle with a live location

1. **Transaction amount units.** The CRM treats `amount` from `/payments/transactions` as major units (dollars)
   and multiplies by 100. Confirm with a known test transaction before trusting recorded amounts.
2. **Paid status values.** Statuses accepted as paid: `succeeded`, `success`, `paid`, `completed`. Confirm the
   exact values GHL returns.
3. **Contact search cursor.** Confirm `searchAfter` is present on each contact; the importer falls back to page
   numbers if it is not.
4. **Webhook delivery setup.** Confirm whether webhooks are delivered from a Marketplace app or a workflow
   webhook action for this account, and that the payload includes `locationId` and `webhookId`.
5. **Duplicate search.** Confirm `/contacts/search/duplicate` matches on the location's duplicate settings
   (phone and/or email) and returns `{ contact: null }` when there is no match.
6. **Workflow triggers.** `/workflows/` lists names and status only; it does not expose triggers. A person must
   check that no published workflow reacts to new contacts or the refinery tag before approving a push.

## Deliberately not used

- No calling, SMS or email-sending endpoints: calls happen in the GHL app.
- No conversation or message endpoints.
- No endpoint that creates payments, invoices or charges.
