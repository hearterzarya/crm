/**
 * Smart Lead Refinery benchmark. Synthetic data only (555 numbers, example.com emails), against the _test database.
 *
 *   node --env-file=../../.env --import tsx test/bench/refinery-bench.ts --sizes 10000,100000 --format csv --layout directory --recovery 100000
 *
 * Runs the one-click path: analysis, the automatic mapping, both engines and the automatic result files. Measures:
 * file store, analysis, ingest (rows/s), each finalize step, peak RSS of this process (which runs the same code as
 * the worker), API-shaped queries, auto-mapping, duplicate and classification accuracy against ground truth, each
 * result file (time, rows, size), and (optionally) recovery after the worker process is killed mid-ingest.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { refineryRules } from '@everthere/shared';
import { loadConfig } from '../../src/config.js';
import { createPrisma } from '../../src/db.js';
import { type Funnel, inspectUpload, processJob, type SheetInfo } from '../../src/domain/refinery/engine.js';
import { generateExport } from '../../src/domain/refinery/exports.js';
import { type FileFormat, shred, storeUpload } from '../../src/domain/refinery/files.js';
import { HEADERS, type Layout, type Truth, writeSyntheticCsv, writeSyntheticXlsx } from '../refinery-synthetic.js';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : fallback;
};
const sizes = arg('sizes', '10000').split(',').map(Number);
const format = arg('format', 'csv') as FileFormat;
const sheets = Number(arg('sheets', '1'));
const recoveryAt = Number(arg('recovery', '0'));
const layout = arg('layout', 'standard') as Layout;
/** Fields the automatic mapping must find for each layout: every column, except the directory's fax column. */
const EXPECTED_MAPPED: Record<Layout, number> = { standard: HEADERS.standard.length, alternate: HEADERS.alternate.length, directory: HEADERS.directory.length - 1 };
const workDir = arg('dir', join(process.cwd(), '.bench'));

const url = process.env.TEST_DATABASE_URL ?? '';
if (!new URL(url).pathname.endsWith('_test')) throw new Error('The benchmark only runs against a database whose name ends in _test');
const storageDir = join(workDir, 'store');
const config = loadConfig({ ...process.env, DATABASE_URL: url, REFINERY_STORAGE_DIR: storageDir });
const db = createPrisma(url);
const deps = { db, config };
const fakeOutbox = { id: '00000000-0000-0000-0000-000000000000', attempts: 1, maxAttempts: 5 };

let peakRss = 0;
const sampler = setInterval(() => {
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
}, 50);
const mb = (b: number) => Math.round(b / 1024 / 1024);
const time = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
  const t = performance.now();
  const r = await fn();
  return [r, Math.round(performance.now() - t)];
};

/** The job "Refine database" creates: every sheet, the automatic mapping, default rules. The lead-list layouts are
 * declared (as an administrator would) so the qualified file is produced too; the directory is not. */
async function createJob(ws: string, uploadId: string, info: SheetInfo[], limit = 2000) {
  const mapping = Object.fromEntries(info.map((s) => [s.name, s.autoMapping]));
  const declared = layout !== 'directory';
  return db.refineryJob.create({
    data: {
      workspaceId: ws,
      uploadId,
      sheets: info.map((s) => s.name),
      mapping,
      rules: refineryRules.parse({ limit }),
      provenance: declared ? 'Synthetic benchmark data generated for this test run' : null,
      attestedAt: declared ? new Date() : null,
      scoringVersion: 1,
      referenceTime: new Date('2026-12-01T00:00:00Z'),
      createdById: ws,
      totalRows: info.reduce((a, s) => a + s.rowCount, 0),
    },
  });
}

async function recovery(ws: string, uploadId: string, info: SheetInfo[], reference: Funnel) {
  const job = await createJob(ws, uploadId, info);
  const child = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'refinery-bench-child.ts'), job.id, ws, storageDir], { env: process.env, stdio: 'ignore' });
  const total = job.totalRows;
  let killedAt = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 100));
    const { processedRows } = await db.refineryJob.findUniqueOrThrow({ where: { id: job.id } });
    if (processedRows >= total * 0.4) {
      child.kill('SIGKILL');
      killedAt = processedRows;
      break;
    }
    if (child.exitCode !== null) throw new Error('Child finished before it could be interrupted; use a larger size');
  }
  await new Promise((r) => setTimeout(r, 500));
  const [, resumeMs] = await time(() => processJob(deps, ws, { jobId: job.id }, fakeOutbox));
  const after = await db.refineryJob.findUniqueOrThrow({ where: { id: job.id } });
  const records = await db.refineryRecord.count({ where: { jobId: job.id } });
  const same = JSON.stringify((after.funnel as unknown as Funnel).outcomes) === JSON.stringify(reference.outcomes);
  await db.refineryJob.delete({ where: { id: job.id } });
  return { killedAtRow: killedAt, resumeMs, recordsAfterResume: records, expected: total, outcomesIdentical: same };
}

const results: Record<string, unknown>[] = [];
await mkdir(workDir, { recursive: true });
for (const n of sizes) {
  const ws = randomUUID();
  const file = join(workDir, `bench-${n}.${format}`);
  const [truth, genMs] = await time<Truth>(() => (format === 'csv' ? writeSyntheticCsv(file, n, layout) : writeSyntheticXlsx(file, n, layout, sheets)));
  const fileBytes = (await stat(file)).size;
  if (global.gc) global.gc();
  const baselineRss = process.memoryUsage().rss;
  peakRss = baselineRss;
  const [stored, storeMs] = await time(() => storeUpload(config, createReadStream(file), format, 2 * 1024 ** 3));
  const up = await db.refineryUpload.create({ data: { workspaceId: ws, fileName: `bench.${format}`, fileSha256: stored.sha256, sizeBytes: stored.sizeBytes, format, storageKey: stored.storageKey, fileKeyEnc: stored.fileKeyEnc, createdById: ws, purgeAfter: new Date(Date.now() + 864e5) } });
  const [, inspectMs] = await time(() => inspectUpload(deps, ws, { uploadId: up.id }, fakeOutbox));
  const info = (await db.refineryUpload.findUniqueOrThrow({ where: { id: up.id } })).sheets as unknown as SheetInfo[];
  const job = await createJob(ws, up.id, info);
  const [, processMs] = await time(() => processJob(deps, ws, { jobId: job.id }, fakeOutbox));
  const done = await db.refineryJob.findUniqueOrThrow({ where: { id: job.id } });
  const funnel = done.funnel as unknown as Funnel;
  const ingestMs = done.ingestedAt!.getTime() - done.startedAt!.getTime();
  const peakDuringRun = peakRss;

  // Queries the UI makes, timed on the full staging table.
  const q: Record<string, number> = {};
  [, q.selectedPage] = await time(() => db.refineryRecord.findMany({ where: { jobId: job.id, selected: true }, orderBy: { rank: 'asc' }, take: 50 }));
  [, q.selectedCount] = await time(() => db.refineryRecord.count({ where: { jobId: job.id, selected: true } }));
  [, q.excludedPageDeep] = await time(() => db.refineryRecord.findMany({ where: { jobId: job.id, outcome: { not: 'qualified' } }, orderBy: { rowNumber: 'asc' }, skip: 5000, take: 50 }));
  [, q.outcomeFilterCount] = await time(() => db.refineryRecord.count({ where: { jobId: job.id, outcome: 'needs_authorization' } }));
  [, q.nameSearch] = await time(() => db.refineryRecord.findMany({ where: { jobId: job.id, OR: [{ firstName: { contains: 'Avery', mode: 'insensitive' } }, { city: { contains: 'Tampa', mode: 'insensitive' } }] }, take: 50 }));
  [, q.recordByRow] = await time(() => db.refineryRecord.findUnique({ where: { jobId_rowNumber: { jobId: job.id, rowNumber: Math.floor(n / 2) } } }));

  // The result files the run queued for itself, built the way the worker builds them.
  const queued = await db.refineryExport.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'asc' } });
  const files: Record<string, { ms: number; rows: number | null; MB: number }> = {};
  peakRss = process.memoryUsage().rss;
  for (const x of queued) {
    const [, ms] = await time(() => generateExport(deps, ws, { exportId: x.id }));
    const built = await db.refineryExport.findUniqueOrThrow({ where: { id: x.id } });
    if (built.status !== 'ready') throw new Error(`${x.kind} export ${built.status}: ${built.error}`);
    files[x.kind] = { ms, rows: built.rowCount, MB: +((built.sizeBytes ?? 0) / 1024 / 1024).toFixed(1) };
  }
  const peakDuringExports = peakRss;

  const s = funnel.stats;
  const mapped = Object.keys(info[0]!.autoMapping).length;
  const detectedDup = (s.duplicateExact ?? 0) + (s.duplicatePhone ?? 0) + (s.duplicateEmail ?? 0);
  const result: Record<string, unknown> = {
    rows: n,
    layout,
    format,
    sheets,
    fileMB: +(fileBytes / 1024 / 1024).toFixed(1),
    generateMs: genMs,
    storeEncryptMs: storeMs,
    inspectMs,
    ingestMs,
    ingestRowsPerSec: Math.round(n / (ingestMs / 1000)),
    finalizeMs: funnel.timings,
    totalProcessMs: processMs,
    baselineRssMB: mb(baselineRss),
    peakRssMB: mb(peakDuringRun),
    peakRssExportsMB: mb(peakDuringExports),
    queriesMs: q,
    files,
    refinedRowsMatch: files.refined?.rows === s.refined,
    autoMapping: { mapped, expected: EXPECTED_MAPPED[layout], exact: mapped === EXPECTED_MAPPED[layout] },
    duplicates: { injected: truth.injectedDuplicates, detected: detectedDup, exactRows: { injected: truth.exactDuplicates, detected: s.duplicateExact ?? 0 }, exact: detectedDup === truth.injectedDuplicates && (s.duplicateExact ?? 0) === truth.exactDuplicates },
    emptyRecords: { injected: truth.emptyRecords, detected: s.emptyRecords ?? 0 },
    classification: {
      exact: s.consumer === truth.consumers && s.business === truth.businesses && s.organization === truth.organizations && s.unknown === truth.unknown,
      truth: { consumer: truth.consumers, business: truth.businesses, organization: truth.organizations, unknown: truth.unknown },
      detected: { consumer: s.consumer, business: s.business, organization: s.organization, unknown: s.unknown },
    },
    invalidContact: { injected: truth.invalidContact, detected: funnel.outcomes.invalid_contact },
    outcomes: funnel.outcomes,
    qualified: funnel.qualified,
    selected: funnel.selected,
  };
  if (recoveryAt && n === recoveryAt) result.recovery = await recovery(ws, up.id, info, funnel);
  results.push(result);
  console.log(JSON.stringify(result));

  for (const x of await db.refineryExport.findMany({ where: { jobId: job.id }, select: { storageKey: true } })) if (x.storageKey) await shred(config, x.storageKey);
  await db.refineryJob.deleteMany({ where: { uploadId: up.id } });
  await db.outboxEvent.deleteMany({ where: { workspaceId: ws } });
  await db.refineryUpload.delete({ where: { id: up.id } });
  await shred(config, stored.storageKey);
  await rm(file, { force: true });
}
clearInterval(sampler);
await db.$disconnect();
console.log('RESULTS', JSON.stringify(results));
