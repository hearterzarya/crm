import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type App, can, ctxOf } from '../http/context.js';
import { AppError, notFound } from '../lib/errors.js';
import { toCsv } from '../lib/tabular.js';
import { audit } from '../domain/audit.js';
import { enqueue } from '../domain/outbox.js';
import { IMPORT_FIELDS, MAX_ROWS, parseFile, validateImport, type ImportField } from '../domain/imports.js';

const idParam = z.object({ id: z.uuid() });

export async function importRoutes(app: App) {
  const { db } = app.deps;

  app.get('/imports', { preValidation: can('data.import') }, async (req) => {
    const ctx = ctxOf(req);
    return db.importJob.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { createdAt: 'desc' }, take: 50 });
  });

  app.get('/imports/fields', { preValidation: can('data.import') }, async () => IMPORT_FIELDS);

  app.post('/imports', { preValidation: can('data.import') }, async (req, reply) => {
    const ctx = ctxOf(req);
    const file = await req.file();
    if (!file) throw new AppError('validation_failed', 'Attach a file');
    const buf = await file.toBuffer();
    if (file.file.truncated) throw new AppError('validation_failed', 'The file is too large');
    const { columns, rows } = await parseFile(file.filename, buf);
    if (!rows.length) throw new AppError('validation_failed', 'The file has no data rows');
    if (rows.length > MAX_ROWS) throw new AppError('validation_failed', `Split the file: at most ${MAX_ROWS.toLocaleString()} rows per import`);
    if (columns.length > 60 || columns.some((c) => !c)) throw new AppError('validation_failed', 'Every column needs a header (60 columns at most)');
    const job = await db.$transaction(async (tx) => {
      const j = await tx.importJob.create({
        data: { workspaceId: ctx.workspaceId, fileName: file.filename.slice(0, 200), fileSha256: createHash('sha256').update(buf).digest('hex'), columns, createdById: ctx.userId!, totals: { rows: rows.length } },
      });
      for (let i = 0; i < rows.length; i += 1000) {
        await tx.importRow.createMany({ data: rows.slice(i, i + 1000).map((data, k) => ({ jobId: j.id, rowNumber: i + k + 2, data })) });
      }
      await audit(tx, ctx, 'import.uploaded', 'import_job', j.id, { rows: { from: null, to: rows.length } });
      return j;
    }, { timeout: 60_000 });
    return reply.status(201).send({ ...job, preview: rows.slice(0, 5) });
  });

  app.get('/imports/:id', { preValidation: can('data.import'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await db.importJob.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!job) throw notFound('Import');
    const [preview, errorSummary] = await Promise.all([
      db.importRow.findMany({ where: { jobId: job.id }, orderBy: { rowNumber: 'asc' }, take: 5, select: { rowNumber: true, data: true, status: true } }),
      db.importError.groupBy({ by: ['code', 'severity'], where: { jobId: job.id }, _count: { _all: true } }),
    ]);
    return { ...job, preview, errorSummary: errorSummary.map((e) => ({ code: e.code, severity: e.severity, count: e._count._all })) };
  });

  /** Saves the column mapping and provenance, then runs a full dry-run validation. Nothing is imported yet. */
  app.put(
    '/imports/:id/mapping',
    {
      preValidation: can('data.import'),
      schema: {
        params: idParam,
        body: z.object({
          mapping: z.partialRecord(z.enum(Object.keys(IMPORT_FIELDS) as [ImportField, ...ImportField[]]), z.string().max(200)),
          provenance: z.string().trim().min(10, 'Describe where this data came from and how the people agreed to be contacted').max(1000),
          consentBasis: z.enum(['none', 'documented']),
          sourceId: z.uuid().nullable().optional(),
        }),
      },
    },
    async (req) => {
      const ctx = ctxOf(req);
      const job = await db.importJob.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId, status: { in: ['uploaded', 'validated'] } } });
      if (!job) throw notFound('Import awaiting mapping');
      const unknown = Object.values(req.body.mapping).filter((c) => !job.columns.includes(c));
      if (unknown.length) throw new AppError('validation_failed', `Unknown column(s): ${unknown.join(', ')}`);
      if (!req.body.mapping.firstName || !(req.body.mapping.phone || req.body.mapping.email)) throw new AppError('validation_failed', 'Map at least First name and Phone or Email');
      await db.importJob.update({ where: { id: job.id }, data: { mapping: req.body.mapping, provenance: req.body.provenance, consentBasis: req.body.consentBasis, defaultSourceId: req.body.sourceId ?? null } });
      const totals = await db.$transaction((tx) => validateImport(tx, ctx.workspaceId, job.id), { timeout: 300_000 });
      return totals;
    },
  );

  app.post('/imports/:id/confirm', { preValidation: can('data.import'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await db.importJob.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId, status: 'validated' } });
    if (!job) throw notFound('Validated import');
    if (!((job.totals as { valid?: number }).valid ?? 0)) throw new AppError('bad_request', 'No valid rows to import');
    await db.$transaction(async (tx) => {
      await tx.importJob.update({ where: { id: job.id }, data: { status: 'queued', confirmedById: ctx.userId } });
      await enqueue(tx, 'import.process', { importJobId: job.id }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'import.confirmed', 'import_job', job.id);
    });
    return { ok: true };
  });

  app.post('/imports/:id/cancel', { preValidation: can('data.import'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const res = await db.importJob.updateMany({ where: { id: req.params.id, workspaceId: ctx.workspaceId, status: { in: ['uploaded', 'validated', 'queued', 'processing'] } }, data: { status: 'cancelled' } });
    if (!res.count) throw notFound('Active import');
    return { ok: true };
  });

  /** Rejected-row report: row numbers and reasons only, no customer values. */
  app.get('/imports/:id/errors.csv', { preValidation: can('data.import'), schema: { params: idParam } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const job = await db.importJob.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!job) throw notFound('Import');
    const errors = await db.importError.findMany({ where: { jobId: job.id }, orderBy: [{ rowNumber: 'asc' }] });
    reply.header('content-disposition', `attachment; filename="import-issues-${job.id.slice(0, 8)}.csv"`);
    return reply.type('text/csv; charset=utf-8').send(
      toCsv({ title: 'Import issues', columns: [{ key: 'rowNumber', label: 'Row' }, { key: 'severity', label: 'Severity' }, { key: 'field', label: 'Field' }, { key: 'code', label: 'Code' }, { key: 'message', label: 'Message' }], rows: errors }),
    );
  });
}
