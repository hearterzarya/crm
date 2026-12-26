# Smart Lead Refinery V2 — QA results

Measured on 2026-12-06 on a Windows 11 desktop with Node 24.12 and a local PostgreSQL. The machine was in use
for other work during the runs, so timings vary by up to 3x between runs. One clue is the data generator, which
uses no database: it took 9.7 s in one 1M run and 28.9 s in another. Correctness figures do not depend on load.

Everything below uses synthetic data (555 numbers, example.com and synthetic mailbox addresses) on the `_test`
database. The exception is the run on the real uploaded file, which used the development database and printed
aggregates only.

## Test suites

| Gate | Result |
| --- | --- |
| `pnpm lint` | Clean |
| `pnpm typecheck` | Clean (shared, API, web) |
| `pnpm test` | Shared: 13 passed. API: 122 passed, of which 70 are unit tests (24 refinery) and 52 integration tests (18 refinery) |
| `pnpm test:e2e` (`PW_CHANNEL=msedge`) | Run 1: 14 passed, 1 failed. Run 2: no failure reported. The refinery spec alone: 4 passed in each of 3 runs |
| `pnpm build` | Web and bundled API, worker and seed build |

The one E2E failure was an element-visibility timeout in the refinery one-click test, during a full-suite run
while the 1M benchmark had just finished and the machine was heavily loaded. It did not happen in the four runs
after that. It is recorded here as intermittent and was not explained.

**What the refinery tests cover**

- Unit tests:
  - cleaning: names, ZIPs, websites, addresses with a city, state and ZIP tail, ZIP/state consistency
  - header normalization and header-row detection
  - automatic mapping of lead-list and directory layouts: every usable column mapped; contradicting headers,
    ties, empty, duplicate and ragged columns
  - combined-format notes only on the field they describe
  - directory classification
  - scoring explanation
- Integration tests:
  - a one-click run with no mapping and no rules
  - the four automatic result files
  - row count of the refined file; no personal data in the reports
  - declaration gating (409, 422, 403, then 200, then 409), with the qualified file made afterwards and audited
  - formula injection
  - a 2,000-row directory file checked against generator truth
  - crash recovery
  - reviews, GHL gating and retention, carried over from V1

## Benchmarks

"Analysis" is the full profiling pass over every row. "Finalize" is the sum of the set-based SQL steps. Memory is
the worker process RSS: during processing, and during result-file generation.

**Lead-list layout (19 columns, CSV)**

| Rows | File | Analysis | Ingest | Finalize | Refined_Database.xlsx | RSS processing | RSS files |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10,000 | 1.6 MB | 2.2 s | 7.4 s | 2.6 s | 5.6 s, 1.5 MB | 342 MB | 411 MB |
| 100,000 | 16.6 MB | 17.0 s | 54.0 s | 12.4 s | 52.6 s, 14.8 MB | 468 MB | 499 MB |
| 500,000 | 84 MB | 73.1 s | 269.4 s | 16.1 s | 88.5 s, 74.3 MB | 700 MB | 1,191 MB* |
| 1,000,000 (run A) | 168 MB | 44.8 s | 162.3 s | 32.0 s | 219.5 s, 148.8 MB | 721 MB | 1,773 MB* |
| 1,000,000 (run B, final code, loaded machine) | 168 MB | 142.8 s | 444.5 s | 80.9 s | 477.0 s, 148.8 MB | 620 MB | **705 MB** |

\* Before the memory fix for the refined file (see "Defects found and fixed" below). Run B is the same data on the
final code.

For comparison, V1 ingested 1,000,000 rows in 300.5 s; V2 run A did it in 162.3 s. Ingest speed varied between
1,850 and 9,900 rows/s across runs of identical code. Parsing, profiling and evaluating a row in Node runs at over
25,000 rows/s, so ingest is bound by Postgres. Runs that followed the deletion of a previous million-row job were
slower, while autovacuum was cleaning about 530,000 dead rows.

**Business-directory layout (the real file's shape: 11 columns)**

| Run | Rows | Analysis | Ingest | Finalize | Refined file | RSS processing / files | Resume after a crash |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CSV, before fixes | 322,677 | 13.4 s | 37.0 s | 4.9 s | 31.1 s, 46.1 MB | 588 / 892 MB | **6.3 hours** |
| CSV, final code | 322,677 | 21.7 s | 107.8 s | 23.5 s | 154.5 s, 46.1 MB | 553 / 628 MB | **63.1 s** |
| XLSX, 3 worksheets | 100,000 | 20.2 s | 56.2 s | 19.0 s | 48.4 s, 14.2 MB | 499 / 470 MB | — |

Recovery test: the worker process is killed at row 130,000 and the job is resumed from its checkpoint.
Afterwards there are 322,677 records, no row is duplicated or lost, and every outcome is identical to an
uninterrupted run.

Record queries on the finished job (a page of selected leads, counts, a deep page of excluded records, a name
search, a record by row) took 1–57 ms. The one exception is an outcome filter count at 1M rows: 222–416 ms.

## Correctness against generator truth

Each synthetic file records what it injected. On the final runs every check is exact:

| Check | 10k–1M lead list | 322,677 directory | 100k XLSX directory |
| --- | --- | --- | --- |
| Columns auto-mapped | 19 of 19 | 10 of 10 | 10 of 10 |
| Duplicates (shared phone/email) | exact (30,157 at 1M) | 17,252 of 17,252 | 5,352 of 5,352 |
| Exact duplicate rows | none injected | 994 of 994 | 306 of 306 |
| Empty records | none injected | 632 of 632 | 183 of 183 |
| Record type (consumer, business, organization, unknown) | exact at every size | exact | exact |
| Invalid contact | exact (39,784 at 1M) | 632 of 632 | 183 of 183 |
| Rows in the refined file = refined count | yes | yes | yes |

At 1M rows, 21,316 records qualified and exactly 2,000 were selected. The directory files produce 0 qualified
leads by design, because they hold no consumer, inquiry or consent evidence.

## Run on the real uploaded database (322,677 rows)

The run used the development environment and the same path as the "Refine database" button. It had no mapping,
no rules and no declaration, and printed aggregates only.

- **Analysis:** 11.3–19.4 s.
  - All 10 usable columns were mapped automatically; V1 mapped 5 of 11.
  - Fax was left unmapped with the note "Fax number: not a contact channel".
  - ContactName was flagged as 14% "Last, First".
- **Processing:** 85–91 s; ingest 65–68 s. With result files: 159–163 s.
- **Engine A (refinement):**
  - 322,677 records read; 321,869 in the refined file
  - 808 exact duplicate rows left out
  - 104,655 shared phones and 11,384 shared emails flagged; nothing merged
  - 45,382 names reordered from "Last, First"; 5,685 with more than one person
  - 15,442 invalid phones; 1,256 invalid websites
- **Record type:** 314,610 business, 8,042 organization, 25 unknown, 0 consumer.
- **Engine B (qualification):** 0 qualified; shortfall 2,000. The evidence that is missing:
  - consumer type: record type or consumer category column
  - service need: service requirement column
  - inquiry: inquiry status and lead source columns
  - authorization: lead source, consent time, consent source and contact permission columns
- **Result files:**
  - `Refined_Database.xlsx`: 321,869 rows, 58 MB
  - `Processing_Report.xlsx`, `Review_Summary.xlsx` (25 records to review) and `Data_Quality_Report.xlsx`
  - No `Qualified_Leads.xlsx`, because nothing qualified
- **Privacy check:** the three reports were decrypted to the git-ignored `.data/reports/real-upload-v2-final/`
  and scanned for email and phone patterns. None were found.

The result is the expected one: the file is a business directory. The software reports what is missing rather
than inventing consumers, consent or inquiries.

## Defects found and fixed during QA

1. **Finalize took 6.3 hours after a resumed run.** After a resume, with two jobs' rows in the table, a skewed
   estimate made Postgres choose a nested loop for the duplicates update (`EXPLAIN` on a normal run shows a hash
   join). The bulk statements now run with `SET LOCAL enable_nestloop = off`. Resume dropped to 63 s.
2. **P2028 at 322,677 rows.** The first fix used Prisma batch transactions, which expire after 5 s. Finalize
   statements and ingest batch commits now use interactive transactions with long timeouts. This was confirmed
   with a 6 s `pg_sleep` in each form.
3. **1.8 GB peak while writing the refined file.** ExcelJS writes worksheet XML into the zip writer without
   backpressure, and compression only advances when the event loop is free. The whole sheet stayed in memory,
   and the output file stayed at 0 bytes until the end. The writer now waits for the zip input to drain after
   each 5,000-row page:
   - 300k wide rows in isolation: 543 MB → 171 MB at the same speed
   - 1M-row benchmark: 1,773 MB → 705 MB

   A follow-up leak (an event listener left behind on each wait) was found from a Node warning and fixed.
4. **Generator truth errors (test code).**
   - The copy marker was read from the wrong column.
   - Empty records repeated and were counted as exact duplicates.
   - Empty records were not counted as invalid contact.
5. **Earlier in V2 development.** These were caught by tests and fixed before the benchmarks:
   - the refined export dropped rows (`NOT (NULL = 'exact')`)
   - a "Last, First" note appeared on an unrelated column
   - an exact-synonym duplicate column was skipped
   - stale worker processes from earlier sessions were still answering jobs

## Not verified

- **GoHighLevel:** duplicate search, workflow list and contact push were not tested against a live location;
  no authorized credentials were provided.
- **Playwright's bundled Chromium:** not downloaded, so E2E ran on the installed Microsoft Edge.
- **Docker images:** not built locally.
- **Excel-saved XLSX files with millions of unique strings:** the shared-string table is held in memory while
  reading. The benchmark XLSX files use inline strings.
- **Timings on a dedicated server:** all figures come from a shared desktop.
