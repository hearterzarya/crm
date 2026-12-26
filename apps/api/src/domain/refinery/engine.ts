import { createHash } from 'node:crypto';
import { REFINERY_FIELDS, REFINERY_OUTCOME_KEYS, type RefineryField, type RefineryMapping, type RefineryOutcome, type RefineryRules, refineryRules, scoreBand } from '@everthere/shared';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Deps } from '../../http/context.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { PermanentJobError } from '../../integrations/ghl/sync.js';
import { enqueue } from '../outbox.js';
import { queueAutoExports } from './exports.js';
import { type FileFormat, openStored, readRows, type SourceRow } from './files.js';
import { analyzeColumns, type ColumnProfile, detectHeaderRow, isSensitiveHeader, maskPreviewCell, SheetProfiler, type Suggestion } from './mapping.js';
import { columnIndex, type ColumnIndex, type EvaluatedRow, evaluateRow, rowContext } from './rows.js';

/**
 * The refinery engine. Two passes over the encrypted upload:
 *   analyze  — header rows, a full-file column profile and the automatic mapping, right after upload;
 *   process  — Engine A (refinement) streams every row through cleaning, normalization and classification into
 *              the staging table in checkpointed batches, then marks exact, phone and email duplicates and CRM
 *              matches in SQL. Engine B (qualification) applies suppression, eligibility, scoring and top-N
 *              selection to the refined records. The result files are then generated automatically.
 * Only counts and codes are logged; record contents never are.
 */

type OutboxJob = { id: string; attempts: number; maxAttempts: number };

export type SheetInfo = {
  name: string;
  headerRow: number;
  headers: string[];
  rowCount: number;
  preview: string[][];
  suggestions: Suggestion[];
  ignored: string[];
  profile: ColumnProfile[];
  autoMapping: Partial<Record<RefineryField, string>>;
  /** Data rows with non-empty cells beyond the header's last column. */
  ragged: number;
};

const PREVIEW_ROWS = 5;
/** Rows read before choosing a sheet's header row. */
const HEADER_SCAN = 10;

/** Header names made unique and non-empty, so a mapping can refer to every column unambiguously. */
export function headerNames(cells: string[]): string[] {
  const seen = new Map<string, number>();
  return cells.map((c, i) => {
    const base = c.replace(/\s+/g, ' ').trim().slice(0, 200) || `Column ${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} (${n})`;
  });
}

/** Turns any failure into a message that is safe to store and log: database errors can quote row values. */
function safeMessage(err: unknown): string {
  if (err instanceof AppError || err instanceof PermanentJobError) return err.message;
  const e = err as { code?: string; name?: string; message?: string };
  if (e?.message?.includes('Unsupported state or unable to authenticate data')) return 'The stored file failed its integrity check';
  if (e?.code === 'ENOENT') return 'The uploaded file is no longer in storage';
  if (e?.name?.startsWith('PrismaClient') || e?.code?.match?.(/^P\d{4}$/)) return `Database error while processing (${e.code ?? e.name})`;
  return `Processing error (${e?.name ?? 'Error'})`;
}

// ───────── Inspect ─────────

export async function inspectUpload(deps: Deps, workspaceId: string, payload: { uploadId: string }, job: OutboxJob) {
  const { db, config } = deps;
  const upload = await db.refineryUpload.findFirst({ where: { id: payload.uploadId, workspaceId } });
  if (upload?.status !== 'inspecting') return { skipped: 'not inspecting' };
  type Pending = { name: string; head: SourceRow[]; info?: Omit<SheetInfo, 'profile' | 'suggestions' | 'autoMapping' | 'ragged'>; profiler?: SheetProfiler };
  const sheets = new Map<string, Pending>();
  const feed = (s: Pending, row: SourceRow) => {
    s.profiler!.add(row.cells);
    s.info!.rowCount++;
    if (s.info!.preview.length < PREVIEW_ROWS) s.info!.preview.push(s.info!.headers.map((h, i) => (isSensitiveHeader(h) ? '' : maskPreviewCell(row.cells[i] ?? ''))));
  };
  // The header row is chosen from the first rows, so title banners above a table are skipped.
  const start = (s: Pending) => {
    const at = detectHeaderRow(s.head.map((r) => r.cells));
    const headers = headerNames(s.head[at]!.cells);
    s.info = { name: s.name, headerRow: s.head[at]!.sourceRow, headers, rowCount: 0, preview: [], ignored: headers.filter(isSensitiveHeader) };
    s.profiler = new SheetProfiler(headers);
    for (const row of s.head.slice(at + 1)) feed(s, row);
    s.head = [];
  };
  try {
    const input = await openStored(config, upload.storageKey, upload.fileKeyEnc);
    for await (const row of readRows(upload.format as FileFormat, input)) {
      let s = sheets.get(row.sheet);
      if (!s) {
        s = { name: row.sheet, head: [] };
        sheets.set(row.sheet, s);
      }
      if (s.profiler) feed(s, row);
      else if (s.head.push(row) >= HEADER_SCAN) start(s);
    }
    for (const s of sheets.values()) if (!s.profiler && s.head.length) start(s);
    if (!sheets.size) throw new AppError('validation_failed', 'The file has no rows');
    const out: SheetInfo[] = [...sheets.values()].map((s) => {
      const analysis = analyzeColumns(s.profiler!.profile());
      return { ...s.info!, ...analysis, ragged: s.profiler!.ragged };
    });
    await db.refineryUpload.update({ where: { id: upload.id }, data: { status: 'ready', sheets: out as unknown as Prisma.InputJsonArray, error: null } });
    return { sheets: out.length, rows: out.reduce((a, s) => a + s.rowCount, 0) };
  } catch (err) {
    const message = safeMessage(err);
    const final = err instanceof AppError || job.attempts >= job.maxAttempts || message.includes('integrity');
    if (final) {
      await db.refineryUpload.update({ where: { id: upload.id }, data: { status: 'failed', error: message } });
      throw new PermanentJobError(message);
    }
    throw new Error(message);
  }
}

// ───────── Process ─────────

type Counters = Record<string, number>;

const COLUMNS = [
  ['rowNumber', 'int'], ['sheet', 'text'], ['sourceRow', 'int'], ['externalId', 'text'], ['firstName', 'text'], ['lastName', 'text'],
  ['companyName', 'text'], ['phone', 'text'], ['email', 'text'], ['country', 'text'], ['state', 'text'], ['city', 'text'], ['zip', 'text'], ['address', 'text'], ['website', 'text'], ['rowHash', 'text'],
  ['serviceText', 'text'], ['serviceCategory', 'text'], ['inquiryStatus', 'text'], ['leadSource', 'text'], ['sourceDate', 'timestamptz'],
  ['consentAt', 'timestamptz'], ['consentSource', 'text'], ['permPhone', 'bool'], ['permEmail', 'bool'], ['dncFlag', 'bool'],
  ['classification', 'text'], ['classReason', 'text'], ['issues', 'text'], ['geoOk', 'bool'], ['serviceOk', 'bool'], ['filterOk', 'bool'],
  ['provenanceOk', 'bool'], ['provenanceIssue', 'text'], ['score', 'int'], ['breakdown', 'text'], ['outcome', 'text'],
] as const;
type Column = (typeof COLUMNS)[number][0];
type StagedRow = EvaluatedRow & { rowNumber: number; sheet: string; sourceRow: number; outcome: RefineryOutcome; rowHash: string | null };

const SEP = String.fromCharCode(1);

/** Identity of a whole source row for exact-duplicate detection: every cell, trimmed and case-folded. */
function rowHash(cells: string[], width: number): string | null {
  const used = cells.slice(0, Math.max(width, cells.length)).map((c) => c.trim().toLowerCase());
  return used.some(Boolean) ? createHash('md5').update(used.join(SEP)).digest('hex') : null;
}

/**
 * The outcome a fresh record will have unless finalize finds it is a duplicate or suppressed. Mirrors OUTCOME_SQL
 * (which stays authoritative); storing it at insert time means finalize only rewrites the rows that change,
 * instead of every row of a million-row table.
 */
export function provisionalOutcome(r: EvaluatedRow, minScore: number): RefineryOutcome {
  if (!r.phone && !r.email) return 'invalid_contact';
  if (r.classification === 'business') return 'business';
  if (r.classification === 'organization') return 'organization';
  if (r.classification === 'unknown') return 'unknown_type';
  if (r.dncFlag) return 'suppressed';
  if (!r.geoOk) return 'out_of_area';
  if (!r.serviceOk) return 'no_service_evidence';
  if (!r.filterOk) return 'filtered_out';
  if (!r.provenanceOk) return 'needs_authorization';
  return r.score < minScore ? 'below_threshold' : 'qualified';
}

const SELECT_LIST = COLUMNS.map(([name]) => (name === 'issues' ? `string_to_array(t."issues", '|')` : name === 'breakdown' ? `t."breakdown"::jsonb` : `t."${name}"`)).join(', ');
const INSERT_SQL = `INSERT INTO refinery_records ("jobId", ${COLUMNS.map(([n]) => `"${n}"`).join(', ')}, "authChannels")
  SELECT $1::uuid, ${SELECT_LIST}, '{}'::text[]
  FROM unnest(${COLUMNS.map(([, type], i) => `$${i + 2}::${type}[]`).join(', ')}) AS t(${COLUMNS.map(([n]) => `"${n}"`).join(', ')})
  ON CONFLICT ("jobId", "rowNumber") DO NOTHING`;

/** One array per column: the whole batch is a single statement with a fixed number of parameters. */
function columnArrays(rows: StagedRow[]): unknown[] {
  return COLUMNS.map(([name]) =>
    rows.map((r) => {
      const v = r[name as Column];
      if (name === 'issues') return (v as string[]).join('|');
      if (name === 'breakdown') return JSON.stringify(v);
      if (v instanceof Date) return v.toISOString();
      return v;
    }),
  );
}

function count(c: Counters, r: EvaluatedRow) {
  const inc = (k: string) => {
    c[k] = (c[k] ?? 0) + 1;
  };
  inc(r.classification);
  if (r.issues.includes('record_empty')) inc('empty');
  if (r.phone) inc('phoneValid');
  if (r.email) inc('emailValid');
  if (!r.phone && !r.email) inc('invalidContact');
  if (r.dncFlag) inc('dnc');
  if (r.geoOk) inc('inArea');
  if (r.serviceOk) inc('serviceMatch');
  if (r.provenanceOk) inc('provenanceOk');
}

export async function processJob(deps: Deps, workspaceId: string, payload: { jobId: string; finalizeOnly?: boolean }, job: OutboxJob) {
  const { db } = deps;
  const rj = await db.refineryJob.findFirst({ where: { id: payload.jobId, workspaceId }, include: { upload: true } });
  if (!rj) return { skipped: 'job deleted' };
  // One run per job at a time: a later request (a review, a resume) waits for the current run and then re-runs.
  const busy = await db.outboxEvent.count({ where: { topic: 'refinery.process', status: 'processing', id: { not: job.id }, payload: { path: ['jobId'], equals: rj.id } } });
  if (busy) {
    await enqueue(db, 'refinery.process', payload, { workspaceId, delayMs: 5000 });
    return { deferred: true };
  }
  if (rj.cancelRequested && rj.status !== 'completed') {
    await db.refineryJob.update({ where: { id: rj.id }, data: { status: 'cancelled', finishedAt: new Date() } });
    return { cancelled: true };
  }
  if (['cancelled', 'failed', 'purged'].includes(rj.status)) return { skipped: rj.status };
  if (rj.status === 'completed' && !payload.finalizeOnly) return { skipped: 'completed' };
  try {
    if (rj.status === 'queued' || rj.status === 'ingesting') {
      const done = await ingest(deps, rj, job);
      if (!done) return { cancelled: true };
    }
    await finalizeJob(deps, rj.id);
    return { finalized: true };
  } catch (err) {
    const message = safeMessage(err);
    if (err instanceof AppError || err instanceof PermanentJobError || job.attempts >= job.maxAttempts || message.includes('integrity') || message.includes('no longer in storage')) {
      await db.refineryJob.update({ where: { id: rj.id }, data: { status: 'failed', error: message, finishedAt: new Date() } });
      throw new PermanentJobError(message);
    }
    // Retried by the runner; ingestion resumes from the last checkpoint.
    throw new Error(message);
  }
}

type LoadedJob = NonNullable<Awaited<ReturnType<Deps['db']['refineryJob']['findFirst']>>> & { upload: { format: string; storageKey: string; fileKeyEnc: string | null; sheets: Prisma.JsonValue } };

/** Streams the selected sheets into the staging table. Returns false if the job was cancelled. */
async function ingest(deps: Deps, rj: LoadedJob, job: OutboxJob): Promise<boolean> {
  const { db, config } = deps;
  const rules = refineryRules.parse(rj.rules) as RefineryRules;
  const mapping = rj.mapping as RefineryMapping;
  const ctx = rowContext(rules, rj.referenceTime);
  const infos = new Map((rj.upload.sheets as unknown as SheetInfo[]).map((s) => [s.name, s]));
  const selected = new Set(rj.sheets);
  const checkpoint = rj.processedRows;
  const counters: Counters = { ...((rj.counters as Counters | null) ?? {}) };
  const log = logger.child({ component: 'refinery', jobId: rj.id });

  await db.refineryJob.update({ where: { id: rj.id }, data: { status: 'ingesting', startedAt: rj.startedAt ?? new Date() } });
  log.info({ event: 'refinery.ingest.start', checkpoint }, 'ingest started');

  let rowNumber = 0;
  let batch: StagedRow[] = [];
  let processed = checkpoint;
  let currentSheet: string | null = null;
  let cols: ColumnIndex = {};
  const started = Date.now();

  const flush = async (): Promise<boolean> => {
    if (batch.length) {
      processed = batch.at(-1)!.rowNumber;
      for (const r of batch) count(counters, r);
      // Interactive rather than a batch: a batch transaction has Prisma's fixed 5 s timeout, which a slow disk can
      // exceed for one batch, failing the run.
      await db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(INSERT_SQL, rj.id, ...columnArrays(batch));
          await tx.refineryJob.update({ where: { id: rj.id }, data: { processedRows: processed, counters } });
          // Heartbeat: keeps the outbox lock fresh so a long ingest is not mistaken for a crashed worker.
          await tx.outboxEvent.updateMany({ where: { id: job.id, status: 'processing' }, data: { lockedAt: new Date() } });
        },
        { maxWait: 60_000, timeout: 5 * 60_000 },
      );
      batch = [];
    }
    const flag = await db.refineryJob.findUnique({ where: { id: rj.id }, select: { cancelRequested: true } });
    return !flag?.cancelRequested;
  };

  const input = await openStored(config, rj.upload.storageKey, rj.upload.fileKeyEnc);
  try {
    for await (const row of readRows(rj.upload.format as FileFormat, input, selected)) {
      const info = infos.get(row.sheet);
      if (!info || row.sourceRow <= info.headerRow) continue;
      rowNumber++;
      if (rowNumber <= checkpoint) continue;
      if (row.sheet !== currentSheet) {
        currentSheet = row.sheet;
        cols = columnIndex(info.headers, mapping[row.sheet] ?? {});
      }
      const ev = evaluateRow(row.cells, cols, ctx);
      if (row.cells.length > info.headers.length && row.cells.slice(info.headers.length).some((c) => c.trim())) ev.issues.push('column_count_mismatch');
      batch.push({ ...ev, rowNumber, sheet: row.sheet, sourceRow: row.sourceRow, outcome: provisionalOutcome(ev, rules.minScore), rowHash: rowHash(row.cells, info.headers.length) });
      if (batch.length >= rules.batchSize && !(await flush())) {
        input.destroy();
        await db.refineryJob.update({ where: { id: rj.id }, data: { status: 'cancelled', finishedAt: new Date() } });
        log.info({ event: 'refinery.cancelled', processed }, 'cancelled');
        return false;
      }
    }
  } finally {
    input.destroy();
  }
  if (!(await flush())) {
    await db.refineryJob.update({ where: { id: rj.id }, data: { status: 'cancelled', finishedAt: new Date() } });
    return false;
  }
  await db.refineryJob.update({ where: { id: rj.id }, data: { status: 'finalizing', totalRows: rowNumber, ingestedAt: new Date() } });
  log.info({ event: 'refinery.ingest.done', rows: rowNumber, ms: Date.now() - started }, 'ingest done');
  return true;
}

// ───────── Finalize (set-based) ─────────

/**
 * Outcome precedence. Every record gets exactly one outcome — the first that applies — so outcome counts always
 * add up to the number of records. Suppression and Do Not Contact can never be overridden by a review.
 */
const OUTCOME_SQL = `CASE
  WHEN phone IS NULL AND email IS NULL THEN 'invalid_contact'
  WHEN COALESCE("classDecision", classification) = 'business' THEN 'business'
  WHEN COALESCE("classDecision", classification) = 'organization' THEN 'organization'
  WHEN COALESCE("classDecision", classification) = 'unknown' THEN 'unknown_type'
  WHEN "dupOfRow" IS NOT NULL THEN 'duplicate'
  WHEN suppressed OR "dncFlag" THEN 'suppressed'
  WHEN NOT "geoOk" THEN 'out_of_area'
  WHEN NOT "serviceOk" THEN 'no_service_evidence'
  WHEN NOT "filterOk" THEN 'filtered_out'
  WHEN "authDecision" = 'rejected' THEN 'authorization_rejected'
  WHEN NOT "provenanceOk" AND "authDecision" IS DISTINCT FROM 'approved' THEN 'needs_authorization'
  WHEN score < $2 THEN 'below_threshold'
  ELSE 'qualified' END`;

export type Funnel = {
  computedAt: string;
  total: number;
  outcomes: Record<RefineryOutcome, number>;
  stages: { key: RefineryOutcome; removed: number; remaining: number }[];
  qualified: number;
  selected: number;
  requested: number;
  shortfall: number;
  stats: Record<string, number>;
  issues: Record<string, number>;
  bands: Record<string, number>;
  services: Record<string, number>;
  timings: Record<string, number>;
  evidence: Evidence[];
};

/** One requirement a record must document to qualify, and whether this file can show it at all. */
export type Evidence = { key: string; label: string; met: number; columns: RefineryField[]; needs: 'any' | 'all'; missing: RefineryField[] };

const EVIDENCE: { key: string; label: string; stat: string; columns: RefineryField[]; needs: 'any' | 'all' }[] = [
  { key: 'consumer', label: 'Identified as an individual consumer', stat: 'consumer', columns: ['recordType', 'consumerCategory'], needs: 'any' },
  { key: 'contact', label: 'Valid phone or email', stat: 'contactValid', columns: ['phone', 'email'], needs: 'any' },
  { key: 'area', label: 'In the target area', stat: 'inArea', columns: ['state'], needs: 'all' },
  { key: 'service', label: 'Requested a service we offer', stat: 'serviceMatch', columns: ['serviceRequirement'], needs: 'all' },
  { key: 'inquiry', label: 'Customer-initiated inquiry', stat: 'explicitInquiry', columns: ['inquiryStatus', 'leadSource'], needs: 'any' },
  { key: 'authorization', label: 'Documented contact authorization', stat: 'provenanceDocumented', columns: ['leadSource', 'consentTimestamp', 'consentSource', 'contactPermission'], needs: 'all' },
  { key: 'eligible', label: 'Not on Do Not Contact or suppression lists', stat: 'notSuppressed', columns: [], needs: 'all' },
];

export async function finalizeJob(deps: Deps, jobId: string): Promise<Funnel> {
  const { db } = deps;
  const rj = await db.refineryJob.findUniqueOrThrow({ where: { id: jobId } });
  const rules = refineryRules.parse(rj.rules);
  const ws = rj.workspaceId;
  const timings: Record<string, number> = {};
  const step = async (name: string, fn: () => Promise<unknown>) => {
    const t = Date.now();
    await fn();
    timings[name] = Date.now() - t;
  };
  await db.refineryJob.update({ where: { id: jobId }, data: { status: 'finalizing' } });

  // The staging table has just grown by up to a million rows; without fresh statistics the planner picks nested
  // loops for the window-function joins below (measured: 193 s instead of under 1 s for 20k rows).
  await step('analyze', () => db.$executeRawUnsafe('ANALYZE refinery_records'));
  // The statements below update up to a million rows by joining a window or lookup result back on the key. A nested
  // loop is never the right plan for them, but a skewed estimate can still make the planner choose one: after a
  // resume, with two jobs' rows in the table, the duplicates step took 6.3 hours instead of 3.5 seconds at 322,677
  // rows. Turning nested loops off for each statement keeps hash joins whatever the statistics say. SET LOCAL needs a
  // transaction; Prisma's default 5 s transaction timeout is far too short for these statements at a million rows.
  const bulk = (sql: string, ...params: unknown[]) =>
    db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL enable_nestloop = off');
        return tx.$executeRawUnsafe(sql, ...params);
      },
      { maxWait: 60_000, timeout: 60 * 60_000 },
    );
  await step('reset', () =>
    bulk(
      `UPDATE refinery_records SET "dupOfRow" = NULL, "dupKind" = NULL, "crmCustomerId" = NULL, suppressed = false, "suppressionReason" = NULL
       WHERE "jobId" = $1::uuid AND ("dupOfRow" IS NOT NULL OR "crmCustomerId" IS NOT NULL OR suppressed)`,
      jobId,
    ),
  );
  // Duplicates: an identical row first, then the same phone, then the same email. The earliest row is kept and
  // later ones point to it. Nothing is merged or deleted; the refined database leaves out exact duplicates only.
  await step('duplicates', async () => {
    for (const [kind, column] of [['exact', '"rowHash"'], ['phone', 'phone'], ['email', 'email']] as const) {
      await bulk(
        `UPDATE refinery_records r SET "dupOfRow" = d.first, "dupKind" = '${kind}'
         FROM (SELECT "rowNumber", min("rowNumber") OVER (PARTITION BY ${column}) AS first FROM refinery_records WHERE "jobId" = $1::uuid AND ${column} IS NOT NULL) d
         WHERE r."jobId" = $1::uuid AND r."rowNumber" = d."rowNumber" AND d.first <> d."rowNumber" AND r."dupOfRow" IS NULL`,
        jobId,
      );
    }
  });
  // Existing CRM customers, by normalized phone first, then email.
  await step('crm', async () => {
    for (const kind of ['phone', 'email'] as const) {
      await bulk(
        `UPDATE refinery_records r SET "crmCustomerId" = m."customerId"
         FROM (SELECT DISTINCT ON (value) value, "customerId" FROM customer_contact_methods WHERE "workspaceId" = $2::uuid AND type = '${kind}' ORDER BY value, "isPrimary" DESC, "createdAt") m
         WHERE r."jobId" = $1::uuid AND r."crmCustomerId" IS NULL AND r.${kind} = m.value`,
        jobId,
        ws,
      );
    }
  });
  // Suppression list (active entries only) and CRM Do Not Contact.
  await step('suppression', async () => {
    for (const kind of ['phone', 'email'] as const) {
      await bulk(
        `UPDATE refinery_records r SET suppressed = true, "suppressionReason" = '${kind === 'phone' ? 'Phone' : 'Email'} is on the suppression list'
         FROM (SELECT DISTINCT value FROM suppression_records WHERE "workspaceId" = $2::uuid AND scope = '${kind}' AND "liftedAt" IS NULL AND value IS NOT NULL) s
         WHERE r."jobId" = $1::uuid AND NOT r.suppressed AND r.${kind} = s.value`,
        jobId,
        ws,
      );
    }
    await bulk(
      `UPDATE refinery_records r SET suppressed = true, "suppressionReason" = 'Existing customer is suppressed or marked Do Not Contact'
       FROM customers c
       WHERE r."jobId" = $1::uuid AND NOT r.suppressed AND r."crmCustomerId" = c.id
         AND (c."doNotContact" OR c."anonymizedAt" IS NOT NULL OR EXISTS (
           SELECT 1 FROM suppression_records s WHERE s."workspaceId" = $2::uuid AND s.scope = 'customer' AND s."customerId" = c.id AND s."liftedAt" IS NULL))`,
      jobId,
      ws,
    );
  });
  await step('outcomes', () =>
    bulk(
      `UPDATE refinery_records SET outcome = ${OUTCOME_SQL} WHERE "jobId" = $1::uuid AND outcome IS DISTINCT FROM (${OUTCOME_SQL})`,
      jobId,
      rules.minScore,
    ),
  );
  // Top-N among qualified records only. If fewer qualify than requested, fewer are selected; nothing is padded.
  await step('selection', async () => {
    await bulk(`UPDATE refinery_records SET selected = false, rank = NULL WHERE "jobId" = $1::uuid AND (selected OR rank IS NOT NULL)`, jobId);
    await bulk(
      `UPDATE refinery_records r SET rank = q.rn, selected = q.rn <= $2
       FROM (SELECT "rowNumber", row_number() OVER (ORDER BY score DESC, "sourceDate" DESC NULLS LAST, "rowNumber") AS rn
             FROM refinery_records WHERE "jobId" = $1::uuid AND outcome = 'qualified') q
       WHERE r."jobId" = $1::uuid AND r."rowNumber" = q."rowNumber"`,
      jobId,
      rules.limit,
    );
  });
  let funnel!: Funnel;
  await step('funnel', async () => {
    funnel = await computeFunnel(deps, jobId, rules.limit, rj.mapping as RefineryMapping);
  });
  funnel.timings = timings;
  await db.refineryJob.update({ where: { id: jobId }, data: { status: 'completed', funnel: funnel as unknown as Prisma.InputJsonObject, finishedAt: new Date(), error: null } });
  await queueAutoExports(deps, jobId);
  logger.info({ component: 'refinery', jobId, event: 'refinery.finalized', total: funnel.total, qualified: funnel.qualified, selected: funnel.selected, timings }, 'finalized');
  return funnel;
}

export async function computeFunnel(deps: Deps, jobId: string, limit: number, mapping: RefineryMapping = {}): Promise<Funnel> {
  const { db } = deps;
  const outcomeRows = await db.$queryRawUnsafe<{ outcome: string; n: number }[]>(`SELECT outcome, count(*)::int AS n FROM refinery_records WHERE "jobId" = $1::uuid GROUP BY outcome`, jobId);
  const outcomes = Object.fromEntries(REFINERY_OUTCOME_KEYS.map((k) => [k, 0])) as Record<RefineryOutcome, number>;
  for (const r of outcomeRows) if (r.outcome in outcomes) outcomes[r.outcome as RefineryOutcome] = r.n;
  const total = outcomeRows.reduce((a, r) => a + r.n, 0);

  // Overlapping statistics: a record can count in several of these, unlike the outcomes above.
  const [stats] = await db.$queryRawUnsafe<Record<string, number>[]>(
    `SELECT
       count(*) FILTER (WHERE COALESCE("classDecision", classification) = 'consumer')::int AS consumer,
       count(*) FILTER (WHERE COALESCE("classDecision", classification) = 'business')::int AS business,
       count(*) FILTER (WHERE COALESCE("classDecision", classification) = 'organization')::int AS organization,
       count(*) FILTER (WHERE COALESCE("classDecision", classification) = 'unknown')::int AS unknown,
       count(*) FILTER (WHERE "classDecision" IS NOT NULL)::int AS "classReviewed",
       count(*) FILTER (WHERE phone IS NOT NULL)::int AS "phoneValid",
       count(*) FILTER (WHERE email IS NOT NULL)::int AS "emailValid",
       count(*) FILTER (WHERE phone IS NOT NULL AND email IS NOT NULL)::int AS "bothValid",
       count(*) FILTER (WHERE "dupKind" = 'exact')::int AS "duplicateExact",
       count(*) FILTER (WHERE 'record_empty' = ANY(issues))::int AS "emptyRecords",
       count(*) FILTER (WHERE "dupKind" IS DISTINCT FROM 'exact' AND NOT ('record_empty' = ANY(issues)))::int AS refined,
       count(*) FILTER (WHERE phone IS NOT NULL OR email IS NOT NULL)::int AS "contactValid",
       count(*) FILTER (WHERE (breakdown->>'explicitInquiry')::int > 0)::int AS "explicitInquiry",
       count(*) FILTER (WHERE NOT suppressed AND NOT "dncFlag")::int AS "notSuppressed",
       count(*) FILTER (WHERE "dupKind" = 'phone')::int AS "duplicatePhone",
       count(*) FILTER (WHERE "dupKind" = 'email')::int AS "duplicateEmail",
       count(*) FILTER (WHERE "crmCustomerId" IS NOT NULL)::int AS "crmMatched",
       count(*) FILTER (WHERE "dncFlag")::int AS "dncInFile",
       count(*) FILTER (WHERE suppressed)::int AS "suppressedInCrm",
       count(*) FILTER (WHERE "geoOk")::int AS "inArea",
       count(*) FILTER (WHERE "serviceOk")::int AS "serviceMatch",
       count(*) FILTER (WHERE "filterOk")::int AS "passesFilters",
       count(*) FILTER (WHERE "provenanceOk")::int AS "provenanceDocumented",
       count(*) FILTER (WHERE "permPhone")::int AS "phonePermission",
       count(*) FILTER (WHERE "permEmail")::int AS "emailPermission",
       count(*) FILTER (WHERE "authDecision" = 'approved')::int AS "authApproved",
       count(*) FILTER (WHERE "authDecision" = 'rejected')::int AS "authRejected",
       count(*) FILTER (WHERE selected)::int AS selected
     FROM refinery_records WHERE "jobId" = $1::uuid`,
    jobId,
  );
  const issueRows = await db.$queryRawUnsafe<{ code: string; n: number }[]>(`SELECT i AS code, count(*)::int AS n FROM refinery_records, unnest(issues) AS i WHERE "jobId" = $1::uuid GROUP BY i`, jobId);
  const scoreRows = await db.$queryRawUnsafe<{ score: number; service: string | null; selected: boolean; n: number }[]>(
    `SELECT score, "serviceCategory" AS service, selected, count(*)::int AS n FROM refinery_records WHERE "jobId" = $1::uuid AND outcome = 'qualified' GROUP BY score, "serviceCategory", selected`,
    jobId,
  );
  const bands: Record<string, number> = { high_intent: 0, qualified: 0 };
  const services: Record<string, number> = {};
  for (const r of scoreRows) {
    if (!r.selected) continue;
    const band = scoreBand(r.score);
    bands[band] = (bands[band] ?? 0) + r.n;
    if (r.service) services[r.service] = (services[r.service] ?? 0) + r.n;
  }
  let remaining = total;
  const stages = REFINERY_OUTCOME_KEYS.filter((k) => k !== 'qualified').map((key) => {
    remaining -= outcomes[key];
    return { key, removed: outcomes[key], remaining };
  });
  const selected = stats?.selected ?? 0;
  return {
    computedAt: new Date().toISOString(),
    total,
    outcomes,
    stages,
    qualified: outcomes.qualified,
    selected,
    requested: limit,
    shortfall: Math.max(0, limit - selected),
    stats: stats ?? {},
    issues: Object.fromEntries(issueRows.map((r) => [r.code, r.n])),
    bands,
    services,
    timings: {},
    evidence: EVIDENCE.map(({ stat, ...e }) => {
      const mapped = (f: RefineryField) => Object.values(mapping).some((m) => m[f]);
      const ok = e.needs === 'any' ? e.columns.length === 0 || e.columns.some(mapped) : e.columns.every(mapped);
      return { ...e, met: stats?.[stat] ?? 0, missing: ok ? [] : e.columns.filter((f) => !mapped(f)) };
    }),
  };
}

export const fieldLabels = (fields: RefineryField[]) => fields.map((f) => REFINERY_FIELDS[f]).join(', ');
