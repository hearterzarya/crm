# Smart Lead Refinery

Sidebar: **Data Intelligence → Smart Lead Refinery** (`/refinery`). Upload a CSV or XLSX database (tested to
1,000,000 rows) and press **Refine database**. Two engines then run without further input:

- **Engine A, refinement**, always completes. It cleans, normalizes, classifies and de-duplicates every record and
  writes `Refined_Database.xlsx`. Missing optional columns never stop it.
- **Engine B, qualification**, looks for individual consumers who asked for home computer or technology support
  and documented how they may be contacted. It selects up to the requested number (2,000 by default) and explains,
  per requirement, what the file could not show.

What it will not do, by design:

- It does not invent, pad or "top up" leads. If fewer records qualify, you get fewer. If none qualify, the run
  still completes and lists the missing evidence.
- It does not treat a phone number or email address as consent. Records without documented, channel-specific
  permission are quarantined for human review. They are not exported as leads and not pushed to GoHighLevel.
- It does not assume an unknown record is a consumer. Without positive evidence the record type is "unknown".
- It does not override Do Not Contact or suppression, not even through review.
- It does not use age, birth date, retirement, income, health, disability, gender, race, religion or similar
  columns. Those columns cannot be mapped at all. Nothing that hints at technical inexperience or vulnerability is
  a scoring input.
- It sends no data to external AI models. Analysis, classification and service matching are deterministic rules
  that run on the server.
- It does not make the data-source declaration for you. Until an administrator makes it, qualified leads stay out
  of downloads and GoHighLevel.
- It does not start calls or messages. Pushing to GoHighLevel creates contacts only, after explicit approval, and
  only when GHL writes are enabled.

Software support does not make a list lawful to call. Purchased or third-party lists will mostly end up quarantined,
which is the intended result. Business and legal review is required before any production acquisition or calling
use ([SECURITY.md](SECURITY.md#compliance-note)).

## Workflow (3 steps)

| Step | What you do | What happens |
| --- | --- | --- |
| 1 Upload database | Drop a file | The file streams to disk encrypted. A repeat upload is recognized by SHA-256. A worker analyzes every row of every worksheet (see below). |
| 2 Refine automatically | Press **Refine database** | Every sheet with rows, the automatic mapping and the saved rules (US, FL, individual consumers, all ten services, 2,000 leads) are used. A worker ingests in batches with a checkpoint per batch, then matches and selects in SQL. Progress shows rows/s and ETA; a run can be cancelled and resumed. |
| 3 Download results | Download | The result files are generated automatically when the run finishes. Qualified leads need the declaration first. |

**Advanced settings** (collapsed, optional) holds everything the old wizard asked for: worksheets, column mapping
overrides and the qualification rules. Only what you change is sent; everything else stays automatic.

The page asks for input only where it must:

- **Ambiguous mapping:** two columns fit one field equally well, so neither is applied. Both are shown as
  suggestions in Advanced settings.
- **Data-source declaration:** after a run, an administrator states where the data came from (at least 20
  characters) and confirms the business may use it. This unlocks `Qualified_Leads.xlsx` and the GoHighLevel push.
  It is audited as `refinery.source_declared` and is never pre-filled or ticked automatically.
- **Reviews:** unknown record types and undocumented authorization, as before.

### Why the first version needed so much manual work

Measured on the 322,677-row upload, the first version auto-mapped only 5 of 11 columns and required 4 screens. The
causes:

1. **Header matching did not split camelCase,** so `CompanyName`, `ZipCode` and `ContactName` matched nothing.
2. **Content detection looked at 50 sampled rows** and recognized only 4 value types.
3. **A 4-screen wizard gated everything:** mapping, filters, dry run, then attestation.
4. **Cleaning and qualification were one engine,** so a run required a phone or email mapping and the attestation
   before anything was processed. A file that could never qualify, such as a business directory, could not even be
   cleaned.

## Automatic database intelligence

`apps/api/src/domain/refinery/mapping.ts`. The analysis streams the whole file once; memory is bounded by the column
count.

- **Header row:** the first of the first 10 rows that is mostly short labels (no emails, phones or dates). Title and
  banner rows above it are skipped.
- **Per column:**
  - fill rate
  - value type: email, phone, ZIP, state, date, website, number or text, by majority of filled cells
  - number of distinct formats, as shapes with digits as 9 and letters as A, never values
  - duplicate columns, by a hash of all values
  - sensitive headers
- **Combined fields:** "street, City, ST 12345" in an address column, "Last, First" or several people in a name
  column. These notes are shown only for the field they describe.
- **Rows** with more cells than the header are counted, and each one is flagged `column_count_mismatch`.

**Mapping.** The 24 fields: Record ID, First name, Last name, Full name, Company name, Record type, Business
category, Consumer category, Phone, Email, Country, State, City, ZIP code, Street address, Website, Service
requirement, Inquiry status, Lead source, Source / inquiry date, Contact permission, Consent timestamp, Consent
source, Do Not Contact status.

Each column is scored against each field:

| Evidence | Points |
| --- | --- |
| Exact header synonym, after normalizing (`CompanyName` → "company name", `Address1` → "address 1") | 100 |
| Partial header synonym | 65 |
| Content matches the field's expected type | +20 |
| Content contradicts it (for example a column headed "Email" that holds phone numbers) | −40 |
| Content alone: email 85, phone 80, website 75, ZIP 70, state 70 | 70–85 |
| A bare "Category" column: business category if company names are present, otherwise unknown | 85 or 60 |

Columns are assigned greedily, highest score first, one column per field. A score of 80 or more with no rival is
**applied automatically**. A rival is another column within 5 points with a similar fill rate. A score of 60–79, or
a tie, is only **suggested**. Everything else stays unmapped with a reason: empty, fax, a copy of another column,
sensitive, or not recognized. A copy of another column is still mapped when its own header names a field exactly.

## Cleaning, normalization and checks

All of this is in `apps/api/src/domain/refinery/normalize.ts` and `rows.ts`.

- **Text:** control and zero-width characters are removed and whitespace is collapsed.
- **Names:**
  - Letters, apostrophes and hyphens are kept.
  - All-upper or all-lower names become title case.
  - "Last, First" is reordered.
  - "John & Jane Smith" keeps the first person, with the shared surname.
  - Honorifics are dropped.
  - Each case is flagged (`name_reordered`, `name_multiple`).
- **Phones:** E.164 format, US numbers by default. **Emails:** lower-case and syntax-checked. Invalid values are
  dropped and recorded as an issue.
- **Location:**
  - States: codes or full names.
  - ZIP codes: "33101-1234", "33101 1234" and lists such as "33101, 33102" keep the first 5 digits; a 4-digit ZIP
    is zero-padded.
  - An address ending in "City, ST 12345" fills a missing city, state or ZIP (`location_from_address`).
  - A ZIP outside its state's ZIP3 ranges is flagged (`zip_state_mismatch`), not changed.
- **Websites:** reduced to the bare domain. Multi-site values such as `a.com^^b.com` keep the first.
- **Dates:** ISO, M/D/YYYY, or an Excel serial number, with years 1990–2100. Future inquiry dates are discarded.
- **Empty records:** no name, company, phone, email or address (`record_empty`). They are left out of the refined
  database and never qualify.
- **Duplicates,** in order: an identical row (md5 of the trimmed, lower-cased cells), then the same phone, then the
  same email. The earliest row is kept and later ones point to it. Exact duplicates are left out of the refined
  database; phone and email duplicates stay in it, flagged with the original's sheet and row.
- **Record type:** only explicit evidence counts. In order:
  - record type
  - business or consumer category, ignoring placeholders such as "All" or "Other"
  - an entity word in the company name (LLC, Inc, Foundation, Church…)
  - a company name together with a company website
  - a company name together with a non-free-mail email domain

  Organization words in a category (for example "Churches & Religious Organizations") make an organization.
  Conflicting evidence makes "unknown", and so does a company name with nothing else. A record is never assumed to
  be a consumer.
- **Service:** mapped to 10 categories by keyword rules in priority order, or by an exact category label:
  - Computer troubleshooting
  - Laptop assistance
  - Printer troubleshooting
  - Windows support
  - Email assistance
  - Wi-Fi troubleshooting
  - Software installation
  - New computer setup
  - Computer training
  - Household technology assistance

  Without a match, the outcome is "no evidence of a requested service". Nothing is inferred from other columns.
- **Permission:** only named channels count, for example "phone, email". A bare "yes" grants nothing, and any
  revocation wins. The Do Not Contact column treats an unrecognized value as Do Not Contact.
- **Documented authorization (provenance)** requires all of the following:
  - a customer-initiated lead source
  - a consent timestamp
  - a consent source that is not third-party
  - a named permitted channel with a valid value for it

  Anything less goes to `needs_authorization`.

### Missing evidence

Every run reports, per qualification requirement, how many records show it, and which columns the file lacks:

| Requirement | Columns | Needs |
| --- | --- | --- |
| Individual consumer | record type or consumer category | any |
| Valid phone or email | phone, email | any |
| In the target area | state | all |
| Requested a service we offer | service requirement | all |
| Customer-initiated inquiry | inquiry status, lead source | any |
| Documented contact authorization | lead source, consent timestamp, consent source, contact permission | all |
| Not on Do Not Contact or suppression lists | none | always checked |

The analysis page warns before the run when these columns are absent. The job page and `Processing_Report.xlsx`
(sheet "Missing evidence") show the same list afterwards.

## Outcomes and selection

Each record gets the first outcome that applies, in this order:

1. No valid phone or email
2. Business record
3. Organization record
4. Record type needs review
5. Duplicate of an earlier record (identical row, then same phone, then same email, within the job)
6. Do Not Contact or suppressed. The source can be:
   - the file's Do Not Contact column, a negative status, or revoked permission
   - the CRM suppression list
   - a CRM customer marked Do Not Contact or anonymized
7. Outside the target area
8. No evidence of a requested service we offer
9. Outside date range or lead source filter
10. Authorization rejected in review
11. Contact authorization not documented
12. Score below the qualification threshold
13. Qualified

Selection takes the top N qualified records by score, then most recent inquiry, then source row. N is the requested
output size; if fewer records qualify, the job reports the shortfall. Matching against the CRM finds existing
customers by phone and email (`customer_contact_methods`). A match is reported, and is excluded only when the
customer is suppressed, marked Do Not Contact, or anonymized.

## Scoring (model v1, 100 points)

| Factor | Points | Evidence |
| --- | --- | --- |
| Explicit technical support inquiry | 35 | Inquiry status shows the person asked (inquiry submitted, callback requested, …) |
| Requested service matches what we offer | 25 | Service text maps to one of the 10 categories |
| Recent customer-initiated inquiry | 15 | Inquiry within the recency window (default 90 days) and source is customer-initiated |
| Customer requested a callback | 15 | Inquiry status says callback |
| Contact method provided by the customer with permission | 10 | Documented authorization with a valid permitted value |

Bands: 80 and above is high intent; 60 and above (the default minimum) is qualified. The score is computed only
from these source facts. The unit test `gives the same score whatever other columns hold` proves that age-like
data cannot change it. Each record's explanation is rebuilt from its stored fields, so it always matches the score.

## Reviews

- **Record type review:** a reviewer decides the record type of records classified "unknown". Only those records
  can be decided.
- **Authorization review:** approve, per channel (phone calls and/or email), the quarantined records for which you
  hold evidence outside the file. A written basis of at least 20 characters is required.
  - A channel is approved only where the record has a valid value for it.
  - Text messages are never approved here.
  - Suppressed and Do Not Contact records cannot be approved.
  - Rejection is also recorded.

Every review is audited with the reviewer and basis, and starts a re-run of matching and selection in the
background. Results stay visible during that re-run, and exports unlock when it finishes.

## Result files

Generated automatically when a run finishes, and again after every review re-run. A newer copy retires the older
one.

| File | Contents | Personal data |
| --- | --- | --- |
| `Refined_Database.xlsx` | Every refined record: cleaned fields, record type with reason, duplicate pointer, CRM match, outcome, score, data issues, source sheet and row. Streamed in pages of 5,000 rows, with a new worksheet every 1,000,000 rows. | Yes. Needs `refinery.export` and `customers.view_pii` |
| `Qualified_Leads.xlsx` (also CSV) | The selected set in rank order: permitted channels, score factors, source row and record ID. Made only after the declaration and when at least one lead is selected. | Yes. Same permissions |
| `Processing_Report.xlsx` | Summary, engine A refinement counts, qualification funnel, missing evidence, column analysis, overlapping statistics, scoring model, timings | No |
| `Review_Summary.xlsx` | Record-type and authorization reviews outstanding and decided, exclusions by reason (quoted values are removed from reasons) | No |
| `Data_Quality_Report.xlsx` | Column analysis, field completeness, validation errors, duplicates, column mapping | No |

Files are stored encrypted and expire after 24 hours; a file can be generated again from the job page. Every
download is audited and sent with `Cache-Control: no-store`. Cells that start with `=`, `+`, `-`, `@`, a tab or a
carriage return are prefixed with `'` to block formula injection.

The quarantined, excluded and review sets are never exported as contact lists. The refined database is the
complete cleaned file for authorized internal use. It is not a calling list, and its "Outcome" column says which
records are not eligible.

## GoHighLevel synchronization

- **Preview:** how many selected records would be created, how many lack an authorized channel, and the
  workflows published in the location. Publishing workflows are listed because a contact-created trigger could
  start outreach; the API does not expose workflow triggers, so a person must check them.
- **Approval** requires all of the following, and the approval is audited along with the workflows seen at the time:
  - the data-source declaration for the run
  - the `refinery.sync` permission
  - a note
  - attestation that the workflows were reviewed
  - attestation that no automated outreach is set up
- **Push:** a worker sends records in batches of 25. Each record is handled as follows:
  - Suppression is re-checked live first.
  - GHL is searched for a duplicate contact. An existing contact is recorded as "exists" and left unchanged.
  - Otherwise a contact is created. It carries only authorized channel values, the configured tag and mapped
    custom fields. GHL DND is set for unauthorized channels; SMS and WhatsApp are always DND.

  A rate limit or outage pauses and retries the batch, and other errors mark only that record as failed.

  When `GHL_WRITES_ENABLED=false`, or outbound contact sync is off, the job is held, not failed, and can be retried.
- **Never:** no opportunities, calls, messages or workflow enrolment.

The duplicate-search and workflow-list endpoints are built to the published API v2 but have **not** been tested
against a live location ([GHL_API_MATRIX.md](GHL_API_MATRIX.md)).

## Architecture

| Piece | File |
| --- | --- |
| Shared types, rules schema, fields, outcomes, scoring | `packages/shared/src/refinery.ts` |
| Encrypted storage and streaming readers (papaparse stream, ExcelJS `WorkbookReader`) | `apps/api/src/domain/refinery/files.ts` |
| Column profiling, header detection, automatic mapping, sensitive columns, masking | `apps/api/src/domain/refinery/mapping.ts` |
| Starting a run with automatic defaults, mapping validation | `apps/api/src/domain/refinery/jobs.ts` |
| Normalization | `apps/api/src/domain/refinery/normalize.ts` |
| Row evaluation, classification, permission, scoring, explanations | `apps/api/src/domain/refinery/rows.ts` |
| Analyze, ingest, finalize, funnel, missing evidence | `apps/api/src/domain/refinery/engine.ts` |
| Result files (streamed refined database, reports) | `apps/api/src/domain/refinery/exports.ts` |
| GoHighLevel push | `apps/api/src/domain/refinery/ghlSync.ts` |
| Retention | `apps/api/src/domain/refinery/retention.ts` |
| HTTP routes | `apps/api/src/modules/refinery.routes.ts` |
| UI | `apps/web/src/pages/Refinery.tsx`, `RefineryJob.tsx`, `apps/web/src/components/refinery.tsx` |
| Migrations | `apps/api/prisma/migrations/20261205195834_lead_refinery`, `20261206090000_refinery_autonomous` (declaration fields, address, website, row hash) |

Tables: `refinery_uploads`, `refinery_jobs`, `refinery_records` (one row per source row, primary key
`(jobId, rowNumber)`), `refinery_exports`, `refinery_syncs`. Worker topics: `refinery.inspect`, `refinery.process`,
`refinery.export`, `refinery.sync`, all on the existing outbox with its retries and dead letters.

### Processing engine

1. **Analyze:** stream every sheet once. Detect the header row, profile every column and build the automatic
   mapping. Only masked samples and value shapes are kept.
2. **Ingest:** stream the rows and evaluate them in Node. Each batch goes in as a single
   `INSERT … SELECT FROM unnest(…) ON CONFLICT DO NOTHING`. One transaction commits the batch, the checkpoint
   (`processedRows`), the counters and the job heartbeat. A crash therefore loses at most the uncommitted batch, and
   a resume skips rows below the checkpoint. A provisional outcome is stored at insert so that finalizing rewrites
   only rows that change. Cancel is checked between batches.
3. **Finalize** runs set-based SQL with per-step timings: `ANALYZE` → reset → duplicates (window `min(rowNumber)`
   per row hash, then per phone, then per email) → CRM match → suppression → outcomes → selection (`row_number()` over score,
   date, row) → funnel. Without `ANALYZE` the duplicates step at 20k rows took 193 s because of a bad plan; with
   it, it takes milliseconds. Each bulk update also runs with `SET LOCAL enable_nestloop = off`: after a resumed run
   at 322,677 rows, a skewed estimate made the planner pick a nested loop and the duplicates step took 6.3 hours
   instead of seconds. These statements join up to a million rows on a key, where a hash join is always right.
   Each runs in its own interactive transaction with a long timeout. Prisma's batch transactions expire after
   5 s, which these statements exceed at a few hundred thousand rows. The same applies to the ingest batch commit.
4. **Result files** are queued in the same step that completes the run.
5. **Concurrency:** another process message for the same job defers itself for 5 s instead of running in parallel.
   A message for a cancelled, failed or deleted job is skipped.

Memory stays flat because rows are never collected. The refined database file is the one place where that needed
extra work. ExcelJS hands worksheet XML to the zip writer without backpressure, and compression only runs when
the event loop is free, so the whole sheet stayed in memory until the end: 1.8 GB at a million rows. The writer now
waits for the zip input to drain after each page of 5,000 rows. For RSS figures, see [LEAD_REFINERY_QA.md](LEAD_REFINERY_QA.md).

## Security and retention

- **Permissions:**
  - `refinery.view`
  - `refinery.manage` (upload, run, review)
  - `refinery.export`
  - `refinery.sync`

  Only Owner and Administrator hold them by default; other roles are granted them in Team management. Personal
  data is masked unless the user has `customers.view_pii`, and exporting the qualified list needs it too.
- **Encryption at rest:** every uploaded file and export has its own AES-256-GCM key, wrapped with
  `ENCRYPTION_KEY`. Deleting a file destroys its key and then removes the file (crypto-shredding).
- **Logs:** application logs contain no cell values. Error messages from parsing and the database are reduced to
  safe text (`safeMessage`), and the job error field never echoes data.
- **Retention:** `REFINERY_RETENTION_DAYS` defaults to 14. The scheduler shreds uploads past their purge date,
  expires exports, and deletes the records of jobs finished longer ago than that, keeping the job's funnel. The
  job and upload deletion endpoints are available at any time.
- **Upload limit:** `REFINERY_MAX_BYTES` defaults to 300 MB. Caddy allows 320 MB on the upload path only (12 MB
  elsewhere), and Compose shares a `refinery` volume between the API and the worker.
- **Audit:** every action is audited: upload, job start, cancel, resume, review, export request, download, sync
  approval and deletion.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `REFINERY_MAX_BYTES` | 314572800 | Largest accepted upload |
| `REFINERY_STORAGE_DIR` | `.data/refinery` (Compose: `/var/lib/everthere/refinery`) | Encrypted files; must be shared by API and worker |
| `REFINERY_RETENTION_DAYS` | 14 | Purge horizon for uploads and records |

## Implementation decisions

- **Postgres as the working set**, not memory: records land in `refinery_records`, and duplicates, CRM matching,
  suppression and selection are single SQL statements over indexes. This keeps memory flat and makes every number
  on screen a query over processed data.
- **Deterministic rules instead of an AI model** for classification and service matching, because the spec forbids
  sending the database to external models. Rules can also be explained per record.
- **Explicit evidence only:** record type, service and permission must come from the file. Anything ambiguous is
  routed to review, not guessed.
- **Two engines, one run.** Cleaning never waits on qualification evidence, and qualification never relaxes its
  requirements to produce output. Both are computed in the same ingest and finalize, so one click yields both.
- **Declaration after the run, not before.** The statement about where the data came from gates only what leaves
  the system as leads (the qualified file and GoHighLevel). Cleaning, analysis and reports do not need it, and the
  administrator sees the results before making the statement.
- **Apply only unambiguous mappings.** A wrong automatic mapping silently corrupts a run; a missing one is visible
  in the analysis and the missing-evidence list. High confidence with no rival is applied; anything else is a
  suggestion.
- **Directory heuristics are evidence, not guesses:** a company name with a company website or a company email
  domain is a business. A company name alone, or with free mail, stays unknown.
- **One outcome per record, in a fixed order,** so the funnel always adds up. Overlapping statistics are shown
  separately and labelled as overlapping.
- **Reviews re-run only finalize, not ingest.** It is cheap (seconds at 500k) and keeps the outcome logic in one
  place. The result files are generated again afterwards; the refined database file is the slow one (10–50 s
  per 100,000 rows in the benchmarks, depending on how many columns are filled).
- **Hash joins are forced for the bulk finalize statements** rather than trusting statistics. One bad estimate
  turned seconds into hours; the cost of forcing is nothing, because no statement there benefits from a nested loop.
- **Shared strings in XLSX:** ExcelJS streams rows, but Excel-saved files keep a shared-string table in memory.
  Workbooks with millions of unique strings can use far more memory than the synthetic, inline-string benchmark.
  Prefer CSV for very large exports from other systems.
