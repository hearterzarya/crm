# Existing system audit

Done before any code was written, as the specification required.

## Repository

The working folder (`GHL-Tool`) was empty apart from an initialized git repository with no commits. There was
no existing code, schema, configuration, data or documentation to preserve, migrate or stay compatible with.
Every file in this repository was written for this project.

## Systems the CRM must work with

| System | What exists | Consequence for the design |
| --- | --- | --- |
| GoHighLevel | The business's CRM and calling platform: contacts, pipelines, calendars, payments, workflows | GHL stays the system for calls and messages. The CRM syncs contacts and opportunities through API v2 and never re-implements a dialer. Pipeline stage IDs and users are read from the live location, not assumed. |
| thewiredwizards.com / everthereit.com | Public websites with inquiry forms | Each form becomes a lead source posting to a signed inquiry webhook; the consent wording shown is recorded with the inquiry. |
| Payment processors (through GHL or directly) | Card processing outside the CRM | The CRM records verified payments with a processor reference; it never touches card data. |

No credentials, API exports, sample data, website code or GHL configuration were provided. Therefore:

- No live GHL call has been made. Endpoint details come from GHL's public documentation; gaps are listed in
  [GHL_API_MATRIX.md](GHL_API_MATRIX.md).
- Stage mapping, user mapping and calendar choice are configuration steps for an administrator, not code.
- Website forms need a small change on the website side to post to the inquiry webhook (documented in the
  Campaigns and lead sources page, which shows the endpoint, header and signing method).

## Environment found on the development machine

| Item | Found | Note |
| --- | --- | --- |
| OS | Windows 11 | Development only; production target is Linux + Docker |
| Node | 24.12 | Matches `engines` (>= 22) |
| pnpm | 9.15.9 | Pinned in `packageManager` |
| PostgreSQL | Local server on port 54329 | Used for `everthere` (dev) and `everthere_test` |
| Docker | CLI 29.1 present, daemon not running | Images could not be built locally; CI builds them |
| Playwright browsers | Not downloaded | E2E ran on the installed Microsoft Edge |

## Data migration

Nothing to migrate from a previous CRM. Existing customers live in GHL and are brought in with the contact
import (with conflict review), or from spreadsheets through Import and export (dry run first, provenance and
consent basis recorded per import).
