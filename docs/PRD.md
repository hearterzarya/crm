# Product requirements

## Problem

The Wired Wizards / everThere IT sells home computer support to consumers in the US. Inquiries arrive from the
website, phone calls and campaigns; GoHighLevel handles calling and messaging. What is missing is one place that
answers: who asked for help, may we contact them, where is each sale, what was actually paid, and what support
is open — with permissions and an audit trail suitable for handling consumer data.

## Users

| Role | Needs |
| --- | --- |
| Owner / Administrator | Full control, team and integration setup, audit, settings |
| Sales manager | Pipeline, team performance, assignment, reports |
| Sales agent | Own leads, call queue, appointments, tasks |
| Support agent | Tickets, customer history, appointments |
| Marketing manager | Lead sources, campaigns, spend, acquisition reports |
| Read-only | Dashboards and reports without edits |

## Scope

In scope: the 20 sections listed below, a bidirectional GHL sync (API v2, Private Integration Token), verified
webhooks, an internal automation engine, imports and exports, RBAC, audit logs, and production deployment files.

Out of scope, by decision:

- A dialer, SMS sender or email sender. Calls happen in GHL; the CRM checks eligibility and links to the GHL contact.
- Scraping or buying lists. "Customer Discovery" records signals the business already has a right to act on
  (customer inquiries, callback requests) and lets staff review them.
- Remote access, unattended device access, or collecting customer credentials.
- Storing card numbers, security codes, bank passwords or payment authentication codes.
- Inferring age or vulnerability, or using them in scoring or targeting.

## Sections

Overview dashboard · Customer discovery · All leads · Customers (Customer 360) · Sales pipeline · Calling activity ·
Appointments · Tasks · Support tickets · Campaigns and lead sources · Automation · Payments · Memberships ·
Reports and analytics · Import and export · Team management · GoHighLevel integration · Notifications ·
Audit logs · System settings. Navigation is filtered by permission and the server enforces the same rules.

## Key rules

- **Eligibility before contact**: record active, no Do Not Contact flag, not suppressed, has the contact method,
  current consent for the channel, requested service offered, customer in the service area, and inside permitted
  contact hours in the customer's time zone. Unknown time zone means "cannot confirm", not "allowed".
- **Pipeline** has 11 fixed stages (`new_inquiry` → `closed_won` / `closed_lost`). Moving forward must satisfy
  every requirement of the stages passed (eligibility, appointment, completed consultation, deal value).
  `closed_lost` needs a reason. `closed_won` never creates a payment.
- **Payments** are recorded only with a processor reference and verification evidence, or confirmed from a GHL
  transaction. Unverified webhook events trigger a verification lookup; they are never proof of payment.
- **Scoring** is transparent and versioned. Factors: customer requested support, service offered, callback
  requested, contact validated, appointment booked, specific service interest.
- **Dashboards** show "Not available" when a number cannot be computed from real data.

## Success measures

- Every customer-facing action can be traced to a consent record and an audit entry.
- No duplicated customers from GHL sync (matched on GHL contact ID, then normalized phone/email).
- Reconciliation between CRM and GHL surfaces conflicts for a person to resolve instead of overwriting.

## Release gates

Production use of acquisition or calling features requires: business review, legal review (TCPA, state
telemarketing and privacy rules), a verified GHL connection with authorized credentials, and the
[RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md).
