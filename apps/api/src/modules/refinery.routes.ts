import {
  maskEmail,
  maskPhone,
  RECORD_CLASSES,
  REFINERY_FIELDS,
  REFINERY_OUTCOME_KEYS,
  REFINERY_OUTCOMES,
  REFINERY_SCORING,
  REFINERY_EXPORT_KINDS,
  REFINERY_EXPORTS,
  REFINERY_SERVICES,
  type RefineryExportKind,
  refineryDeclaration,
  refineryJobInput,
  refineryRules,
  SCORE_BANDS,
  scoreBand,
} from '@everthere/shared';
import { z } from 'zod';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, can, ctxOf, has } from '../http/context.js';
import { AppError, forbidden, notFound } from '../lib/errors.js';
import { audit } from '../domain/audit.js';
import { enqueue } from '../domain/outbox.js';
import { formatFromName, openStored, shred, storeUpload } from '../domain/refinery/files.js';
import type { SheetInfo } from '../domain/refinery/engine.js';
import { permittedChannels, queueExports } from '../domain/refinery/exports.js';
import { RULES_KEY, savedRules, startRefinement } from '../domain/refinery/jobs.js';
import { REFINERY_GHL_FIELDS, refineryContactBody, refinerySyncInput } from '../domain/refinery/ghlSync.js';
import { ISSUE_LABELS, scoreExplanation } from '../domain/refinery/rows.js';
import { clientFor, loadConnection, syncSettings } from '../integrations/ghl/service.js';

const idParam = z.object({ id: z.uuid() });
const rowParam = z.object({ id: z.uuid(), row: z.coerce.number().int().min(1) });

const VIEWS = ['selected', 'qualified', 'review_class', 'review_auth', 'excluded', 'all'] as const;
const SORTS = { rank: 'rank', score: 'score', sourceDate: 'sourceDate', rowNumber: 'rowNumber', state: 'state', city: 'city' } as const;
/** Prisma accepts a nulls position only on nullable columns. */
const NULLABLE_SORTS = new Set<string>(['rank', 'sourceDate', 'state', 'city']);

const recordsQuery = z.object({
  view: z.enum(VIEWS).default('selected'),
  outcome: z.enum(REFINERY_OUTCOME_KEYS).optional(),
  band: z.enum(['high_intent', 'qualified', 'review']).optional(),
  service: z.enum(Object.keys(REFINERY_SERVICES) as [string, ...string[]]).optional(),
  q: z.string().trim().max(100).optional(),
  sort: z.enum(Object.keys(SORTS) as [keyof typeof SORTS, ...(keyof typeof SORTS)[]]).optional(),
  dir: z.enum(['asc', 'desc']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(10).max(200).default(50),
});

type RecordRow = Prisma.RefineryRecordGetPayload<object>;

function presentRecord(r: RecordRow, pii: boolean) {
  return {
    rowNumber: r.rowNumber,
    sheet: r.sheet,
    sourceRow: r.sourceRow,
    externalId: r.externalId,
    firstName: r.firstName,
    lastName: pii ? r.lastName : r.lastName ? `${r.lastName.slice(0, 1)}.` : null,
    companyName: r.companyName,
    phone: r.phone ? (pii ? r.phone : maskPhone(r.phone)) : null,
    email: r.email ? (pii ? r.email : maskEmail(r.email)) : null,
    city: r.city,
    state: r.state,
    zip: pii ? r.zip : r.zip ? `${r.zip.slice(0, 3)}••` : null,
    serviceCategory: r.serviceCategory,
    serviceText: r.serviceText,
    inquiryStatus: r.inquiryStatus,
    leadSource: r.leadSource,
    sourceDate: r.sourceDate,
    consentAt: r.consentAt,
    consentSource: r.consentSource,
    classification: r.classDecision ?? r.classification,
    classReason: r.classReason,
    classDecision: r.classDecision,
    issues: r.issues,
    score: r.score,
    band: scoreBand(r.score),
    outcome: r.outcome,
    selected: r.selected,
    rank: r.rank,
    dupOfRow: r.dupOfRow,
    dupKind: r.dupKind,
    crmMatch: r.crmCustomerId !== null,
    suppressed: r.suppressed || r.dncFlag,
    provenanceOk: r.provenanceOk,
    provenanceIssue: r.provenanceIssue,
    authDecision: r.authDecision,
    authChannels: r.authChannels,
    channels: permittedChannels(r),
    ghlStatus: r.ghlStatus,
    ghlError: r.ghlError,
  };
}

function viewWhere(view: (typeof VIEWS)[number]): Prisma.RefineryRecordWhereInput {
  switch (view) {
    case 'selected':
      return { selected: true };
    case 'qualified':
      return { outcome: 'qualified' };
    case 'review_class':
      return { outcome: 'unknown_type' };
    case 'review_auth':
      return { outcome: 'needs_authorization' };
    case 'excluded':
      return { outcome: { notIn: ['qualified'] } };
    case 'all':
      return {};
  }
}

export async function refineryRoutes(app: App) {
  const { db, config } = app.deps;

  const loadJob = async (workspaceId: string, id: string) => {
    const job = await db.refineryJob.findFirst({ where: { id, workspaceId }, include: { upload: { select: { id: true, fileName: true, sizeBytes: true, format: true, status: true } } } });
    if (!job) throw notFound('Refinery job');
    return job;
  };

  // ───────── Reference data ─────────

  app.get('/refinery/meta', { preValidation: can('refinery.view') }, async (req) => ({
    fields: REFINERY_FIELDS,
    services: REFINERY_SERVICES,
    outcomes: REFINERY_OUTCOMES,
    classes: RECORD_CLASSES,
    scoring: REFINERY_SCORING,
    bands: SCORE_BANDS,
    issues: ISSUE_LABELS,
    exportKinds: REFINERY_EXPORTS,
    ghlFields: REFINERY_GHL_FIELDS,
    defaults: await savedRules(app.deps, ctxOf(req).workspaceId),
    limits: { maxUploadBytes: config.REFINERY_MAX_BYTES, retentionDays: config.REFINERY_RETENTION_DAYS },
  }));

  app.put('/refinery/rules', { preValidation: can('refinery.manage'), schema: { body: refineryRules } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await savedRules(app.deps, ctx.workspaceId);
    await db.$transaction(async (tx) => {
      await tx.systemSetting.upsert({
        where: { workspaceId_key: { workspaceId: ctx.workspaceId, key: RULES_KEY } },
        create: { workspaceId: ctx.workspaceId, key: RULES_KEY, value: req.body, updatedById: ctx.userId },
        update: { value: req.body, updatedById: ctx.userId },
      });
      await audit(tx, ctx, 'refinery.rules_saved', 'system_setting', null, { rules: { from: before, to: req.body } });
    });
    return req.body;
  });

  // ───────── Uploads ─────────

  app.get('/refinery/uploads', { preValidation: can('refinery.view') }, async (req) => {
    const ctx = ctxOf(req);
    const uploads = await db.refineryUpload.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { createdAt: 'desc' }, take: 50, omit: { storageKey: true, fileKeyEnc: true } });
    return uploads.map((u) => ({ ...u, sheets: (u.sheets as unknown as SheetInfo[]).map((s) => ({ name: s.name, rowCount: s.rowCount, columns: s.headers.length })) }));
  });

  /** Streams the file straight to encrypted storage; the request body is never held in memory. */
  app.post('/refinery/uploads', { preValidation: can('refinery.manage'), bodyLimit: config.REFINERY_MAX_BYTES + 1024 * 1024 }, async (req, reply) => {
    const ctx = ctxOf(req);
    const file = await req.file({ limits: { fileSize: config.REFINERY_MAX_BYTES, files: 1 } });
    if (!file) throw new AppError('validation_failed', 'Attach a file');
    const format = formatFromName(file.filename);
    const stored = await storeUpload(config, file.file, format, config.REFINERY_MAX_BYTES);
    if (file.file.truncated) {
      await shred(config, stored.storageKey);
      throw new AppError('validation_failed', `The file is larger than ${Math.round(config.REFINERY_MAX_BYTES / 1024 / 1024)} MB`);
    }
    const existing = await db.refineryUpload.findFirst({ where: { workspaceId: ctx.workspaceId, fileSha256: stored.sha256, purgedAt: null }, omit: { storageKey: true, fileKeyEnc: true } });
    if (existing) {
      await shred(config, stored.storageKey);
      return reply.status(200).send({ ...existing, duplicate: true });
    }
    const upload = await db.$transaction(async (tx) => {
      const u = await tx.refineryUpload.create({
        data: {
          workspaceId: ctx.workspaceId,
          fileName: file.filename.replace(/[\\/]/g, '_').slice(0, 200),
          fileSha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
          format,
          storageKey: stored.storageKey,
          fileKeyEnc: stored.fileKeyEnc,
          createdById: ctx.userId!,
          purgeAfter: new Date(Date.now() + config.REFINERY_RETENTION_DAYS * 864e5),
        },
        omit: { storageKey: true, fileKeyEnc: true },
      });
      await enqueue(tx, 'refinery.inspect', { uploadId: u.id }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'refinery.uploaded', 'refinery_upload', u.id, { sizeBytes: { from: null, to: stored.sizeBytes }, format: { from: null, to: format } });
      return u;
    });
    return reply.status(201).send({ ...upload, duplicate: false });
  });

  app.get('/refinery/uploads/:id', { preValidation: can('refinery.view'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const u = await db.refineryUpload.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, omit: { storageKey: true, fileKeyEnc: true } });
    if (!u) throw notFound('Upload');
    return u;
  });

  /** Secure deletion of the uploaded file: the ciphertext is removed and its key destroyed. */
  app.delete('/refinery/uploads/:id', { preValidation: can('refinery.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const u = await db.refineryUpload.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!u) throw notFound('Upload');
    const running = await db.refineryJob.count({ where: { uploadId: u.id, status: { in: ['queued', 'ingesting', 'finalizing'] } } });
    if (running) throw new AppError('conflict', 'A job is still processing this file. Cancel it first.');
    await db.$transaction(async (tx) => {
      await tx.refineryUpload.update({ where: { id: u.id }, data: { status: 'purged', purgedAt: new Date(), fileKeyEnc: null, sheets: [] } });
      await audit(tx, ctx, 'refinery.upload_deleted', 'refinery_upload', u.id);
    });
    await shred(config, u.storageKey);
    return { ok: true };
  });

  // ───────── Jobs ─────────

  app.get('/refinery/jobs', { preValidation: can('refinery.view') }, async (req) => {
    const ctx = ctxOf(req);
    return db.refineryJob.findMany({
      where: { workspaceId: ctx.workspaceId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, status: true, totalRows: true, processedRows: true, createdAt: true, startedAt: true, finishedAt: true, error: true, funnel: true, rules: true, attestedAt: true, upload: { select: { id: true, fileName: true } } },
    });
  });

  /** One click: every sheet, the automatic mapping and the saved rules unless the administrator adjusted them. */
  app.post('/refinery/jobs', { preValidation: can('refinery.manage'), schema: { body: refineryJobInput } }, async (req, reply) => {
    const job = await startRefinement(app.deps, ctxOf(req), req.body);
    return reply.status(201).send(job);
  });

  /**
   * The administrator's own statement of where the data came from and that the business may use it. It is never
   * assumed: until it is recorded, qualified leads stay out of exports and GoHighLevel.
   */
  app.post('/refinery/jobs/:id/declaration', { preValidation: can('refinery.manage'), schema: { params: idParam, body: refineryDeclaration } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    if (job.attestedAt) throw new AppError('conflict', 'The data source is already declared for this run');
    const updated = await db.$transaction(async (tx) => {
      const j = await tx.refineryJob.update({ where: { id: job.id }, data: { provenance: req.body.provenance, attestedAt: new Date(), attestedById: ctx.userId } });
      await audit(tx, ctx, 'refinery.source_declared', 'refinery_job', job.id, { provenance: { from: null, to: req.body.provenance }, attested: { from: false, to: true } });
      return j;
    });
    const funnel = (job.funnel ?? {}) as { selected?: number };
    if (job.status === 'completed' && (funnel.selected ?? 0) > 0 && ctx.userId) await queueExports(app.deps, job.id, ctx.workspaceId, ctx.userId, ['qualified']);
    return { attestedAt: updated.attestedAt };
  });

  app.get('/refinery/jobs/:id', { preValidation: can('refinery.view'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    const [exports, syncs] = await Promise.all([
      db.refineryExport.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'desc' }, omit: { storageKey: true, fileKeyEnc: true } }),
      db.refinerySync.findMany({ where: { jobId: job.id }, orderBy: { createdAt: 'desc' } }),
    ]);
    const elapsedMs = job.startedAt ? (job.finishedAt ?? new Date()).getTime() - job.startedAt.getTime() : 0;
    const rate = elapsedMs > 0 && job.status === 'ingesting' ? job.processedRows / (elapsedMs / 1000) : null;
    return { ...job, exports, syncs, progress: { elapsedMs, rowsPerSecond: rate, etaSeconds: rate ? Math.round((job.totalRows - job.processedRows) / rate) : null } };
  });

  app.post('/refinery/jobs/:id/cancel', { preValidation: can('refinery.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    if (!['queued', 'ingesting', 'finalizing'].includes(job.status)) throw new AppError('conflict', 'Only a running job can be cancelled');
    await db.refineryJob.update({ where: { id: job.id }, data: { cancelRequested: true } });
    await audit(db, ctx, 'refinery.job_cancel_requested', 'refinery_job', job.id);
    return { ok: true };
  });

  /** Continues a cancelled or failed job from its last checkpoint. */
  app.post('/refinery/jobs/:id/resume', { preValidation: can('refinery.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    if (!['cancelled', 'failed'].includes(job.status)) throw new AppError('conflict', 'Only a cancelled or failed job can be resumed');
    if (job.upload.status !== 'ready') throw new AppError('conflict', 'The uploaded file has been deleted; start a new upload');
    await db.$transaction(async (tx) => {
      await tx.refineryJob.update({ where: { id: job.id }, data: { status: job.ingestedAt ? 'finalizing' : 'ingesting', cancelRequested: false, error: null, finishedAt: null } });
      await enqueue(tx, 'refinery.process', { jobId: job.id, finalizeOnly: !!job.ingestedAt }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'refinery.job_resumed', 'refinery_job', job.id, { checkpoint: { from: null, to: job.processedRows } });
    });
    return { ok: true };
  });

  /** Re-runs matching, outcomes and selection (after reviews, or after the CRM suppression list changed). */
  app.post('/refinery/jobs/:id/refinalize', { preValidation: can('refinery.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    if (job.status !== 'completed') throw new AppError('conflict', 'The job has not finished processing');
    await db.$transaction(async (tx) => {
      await tx.refineryJob.update({ where: { id: job.id }, data: { status: 'finalizing' } });
      await enqueue(tx, 'refinery.process', { jobId: job.id, finalizeOnly: true }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'refinery.job_refinalized', 'refinery_job', job.id);
    });
    return { ok: true };
  });

  /** Secure deletion of a job: staged records, exports (ciphertext and keys) and GHL sync details. */
  app.delete('/refinery/jobs/:id', { preValidation: can('refinery.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    if (['queued', 'ingesting', 'finalizing'].includes(job.status)) throw new AppError('conflict', 'Cancel the job before deleting it');
    const running = await db.refinerySync.count({ where: { jobId: job.id, status: { in: ['queued', 'running'] } } });
    if (running) throw new AppError('conflict', 'A GoHighLevel sync is still running for this job');
    const exports = await db.refineryExport.findMany({ where: { jobId: job.id }, select: { storageKey: true } });
    await db.$transaction(async (tx) => {
      await tx.refineryJob.delete({ where: { id: job.id } });
      await audit(tx, ctx, 'refinery.job_deleted', 'refinery_job', job.id, { rows: { from: job.totalRows, to: 0 } });
    }, { timeout: 120_000 });
    for (const e of exports) await shred(config, e.storageKey);
    return { ok: true };
  });

  // ───────── Records ─────────

  app.get('/refinery/jobs/:id/records', { preValidation: can('refinery.view'), schema: { params: idParam, querystring: recordsQuery } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    const q = req.query;
    const pii = has(ctx, 'customers.view_pii');
    const where: Prisma.RefineryRecordWhereInput = { jobId: job.id, ...viewWhere(q.view) };
    if (q.outcome) where.outcome = q.outcome;
    if (q.service) where.serviceCategory = q.service;
    if (q.band === 'high_intent') where.score = { gte: REFINERY_SCORING.bands.highIntent };
    else if (q.band === 'qualified') where.score = { gte: REFINERY_SCORING.bands.qualified, lt: REFINERY_SCORING.bands.highIntent };
    else if (q.band === 'review') where.score = { lt: REFINERY_SCORING.bands.qualified };
    if (q.q) {
      const term = q.q;
      const digits = term.replace(/\D/g, '');
      where.OR = [
        { firstName: { contains: term, mode: 'insensitive' } },
        { lastName: { contains: term, mode: 'insensitive' } },
        { city: { contains: term, mode: 'insensitive' } },
        { externalId: { equals: term } },
        ...(pii ? [{ email: { contains: term.toLowerCase() } }, ...(digits.length >= 4 ? [{ phone: { contains: digits } }] : [])] : []),
      ];
    }
    const sortKey = q.sort ?? (q.view === 'selected' || q.view === 'qualified' ? 'rank' : 'rowNumber');
    const dir = q.dir ?? (sortKey === 'score' || sortKey === 'sourceDate' ? 'desc' : 'asc');
    const [items, total] = await Promise.all([
      db.refineryRecord.findMany({ where, orderBy: [{ [SORTS[sortKey]]: NULLABLE_SORTS.has(sortKey) ? { sort: dir, nulls: 'last' } : dir }, { rowNumber: 'asc' }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
      db.refineryRecord.count({ where }),
    ]);
    return { items: items.map((r) => presentRecord(r, pii)), total, page: q.page, pageSize: q.pageSize, masked: !pii };
  });

  app.get('/refinery/jobs/:id/records/:row', { preValidation: can('refinery.view'), schema: { params: rowParam } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    const r = await db.refineryRecord.findUnique({ where: { jobId_rowNumber: { jobId: job.id, rowNumber: req.params.row } } });
    if (!r) throw notFound('Record');
    const rules = refineryRules.parse(job.rules);
    const cls = r.classDecision ?? r.classification;
    const checks = [
      { key: 'contact', label: 'Valid phone or email', ok: !!(r.phone || r.email), detail: [r.phone ? 'phone valid' : null, r.email ? 'email valid' : null].filter(Boolean).join(', ') || 'neither is valid' },
      { key: 'class', label: 'Individual consumer', ok: cls === 'consumer', detail: r.classDecision ? `Decided in review: ${RECORD_CLASSES[r.classDecision as keyof typeof RECORD_CLASSES]}` : r.classReason },
      { key: 'duplicate', label: 'Not a duplicate', ok: r.dupOfRow === null, detail: r.dupOfRow ? `Same ${r.dupKind} as row ${r.dupOfRow}` : 'First occurrence' },
      { key: 'suppression', label: 'Not Do Not Contact or suppressed', ok: !r.suppressed && !r.dncFlag, detail: r.suppressionReason ?? (r.dncFlag ? 'Do Not Contact in the file, a negative status, or declined permission' : 'No restriction found') },
      { key: 'area', label: 'In the target area', ok: r.geoOk, detail: [r.city, r.state].filter(Boolean).join(', ') || 'No location' },
      { key: 'service', label: 'Requested a service we offer', ok: r.serviceOk, detail: r.serviceCategory ? REFINERY_SERVICES[r.serviceCategory as keyof typeof REFINERY_SERVICES] : 'No matching service in the request' },
      { key: 'filters', label: 'Within date and source filters', ok: r.filterOk, detail: r.filterOk ? 'Passes' : 'Outside the inquiry date range or lead source filter' },
      {
        key: 'authorization',
        label: 'Contact authorization',
        ok: r.provenanceOk || r.authDecision === 'approved',
        detail: r.provenanceOk ? 'Documented in the source data' : r.authDecision ? `${r.authDecision === 'approved' ? 'Approved' : 'Rejected'} in review: ${r.authBasis ?? ''}` : (r.provenanceIssue ?? ''),
      },
      { key: 'score', label: `Score at least ${rules.minScore}`, ok: r.score >= rules.minScore, detail: `${r.score} (${SCORE_BANDS[scoreBand(r.score)]})` },
    ];
    return {
      record: presentRecord(r, has(ctx, 'customers.view_pii')),
      outcomeLabel: REFINERY_OUTCOMES[r.outcome as keyof typeof REFINERY_OUTCOMES] ?? r.outcome,
      checks,
      factors: scoreExplanation(r, rules.recentDays),
      scoringVersion: job.scoringVersion,
      scoredAt: job.ingestedAt,
      issues: r.issues.map((i) => ISSUE_LABELS[i as keyof typeof ISSUE_LABELS] ?? i),
    };
  });

  // ───────── Reviews ─────────

  const queueRefinalize = (workspaceId: string, jobId: string) => enqueue(db, 'refinery.process', { jobId, finalizeOnly: true }, { workspaceId, delayMs: 2000 });
  const reviewable = (job: { status: string; ingestedAt: Date | null }) => {
    if (!job.ingestedAt || !['completed', 'finalizing'].includes(job.status)) throw new AppError('conflict', 'Wait for the job to finish before reviewing');
  };

  app.post(
    '/refinery/jobs/:id/review/classification',
    { preValidation: can('refinery.manage'), schema: { params: idParam, body: z.object({ rows: z.array(z.number().int().min(1)).min(1).max(1000), decision: z.enum(['consumer', 'business', 'organization']) }) } },
    async (req) => {
      const ctx = ctxOf(req);
      const job = await loadJob(ctx.workspaceId, req.params.id);
      reviewable(job);
      const n = await db.$transaction(async (tx) => {
        const res = await tx.refineryRecord.updateMany({
          where: { jobId: job.id, rowNumber: { in: req.body.rows }, classification: 'unknown' },
          data: { classDecision: req.body.decision, reviewedById: ctx.userId, reviewedAt: new Date() },
        });
        await audit(tx, ctx, 'refinery.class_reviewed', 'refinery_job', job.id, { decision: { from: null, to: req.body.decision }, records: { from: null, to: res.count } });
        return res.count;
      });
      await db.refineryJob.update({ where: { id: job.id }, data: { status: 'finalizing' } });
      await queueRefinalize(ctx.workspaceId, job.id);
      return { updated: n };
    },
  );

  app.post(
    '/refinery/jobs/:id/review/authorization',
    {
      preValidation: can('refinery.manage'),
      schema: {
        params: idParam,
        body: z
          .object({
            rows: z.array(z.number().int().min(1)).min(1).max(1000),
            decision: z.enum(['approved', 'rejected']),
            channels: z.array(z.enum(['phone', 'email'])).max(2).default([]),
            basis: z.string().trim().min(20, 'Describe the documented authorization you verified').max(1000),
          })
          .refine((b) => b.decision === 'rejected' || b.channels.length > 0, { message: 'Choose the channels the person authorized', path: ['channels'] }),
      },
    },
    async (req) => {
      const ctx = ctxOf(req);
      const job = await loadJob(ctx.workspaceId, req.params.id);
      reviewable(job);
      const { rows, decision, channels, basis } = req.body;
      // Only records that are waiting on authorization (or were reviewed before) can be decided; suppression and
      // Do Not Contact are never overridable, and a channel can only be approved where its value is valid.
      const n = await db.$transaction(async (tx) => {
        const base: Prisma.RefineryRecordWhereInput = { jobId: job.id, rowNumber: { in: rows }, outcome: { in: ['needs_authorization', 'authorization_rejected', 'qualified', 'below_threshold'] }, provenanceOk: false, suppressed: false, dncFlag: false };
        let count = 0;
        if (decision === 'rejected') {
          count = (await tx.refineryRecord.updateMany({ where: base, data: { authDecision: 'rejected', authChannels: [], authBasis: basis, reviewedById: ctx.userId, reviewedAt: new Date() } })).count;
        } else {
          for (const combo of [['phone', 'email'], ['phone'], ['email']] as const) {
            const allowed = channels.filter((c) => (combo as readonly string[]).includes(c));
            if (!allowed.length) continue;
            const where: Prisma.RefineryRecordWhereInput = {
              ...base,
              // Prisma's `not` would also drop NULL (never reviewed), so list the reviewable states explicitly.
              OR: [{ authDecision: null }, { authDecision: 'rejected' }],
              ...(combo.length === 2 ? { phone: { not: null }, email: { not: null } } : combo[0] === 'phone' ? { phone: { not: null }, email: null } : { email: { not: null }, phone: null }),
            };
            count += (await tx.refineryRecord.updateMany({ where, data: { authDecision: 'approved', authChannels: allowed, authBasis: basis, reviewedById: ctx.userId, reviewedAt: new Date() } })).count;
          }
        }
        await audit(tx, ctx, 'refinery.authorization_reviewed', 'refinery_job', job.id, { decision: { from: null, to: decision }, channels: { from: null, to: channels }, records: { from: null, to: count }, basis: { from: null, to: basis } });
        return count;
      });
      await db.refineryJob.update({ where: { id: job.id }, data: { status: 'finalizing' } });
      await queueRefinalize(ctx.workspaceId, job.id);
      return { updated: n };
    },
  );

  // ───────── Exports ─────────

  const exportBody = z.object({ kind: z.enum(REFINERY_EXPORT_KINDS), format: z.enum(['csv', 'xlsx']).default('xlsx') });
  const canExportKind = (ctx: ReturnType<typeof ctxOf>, kind: string) => !REFINERY_EXPORTS[kind as RefineryExportKind]?.pii || has(ctx, 'customers.view_pii');

  app.get('/refinery/exports', { preValidation: can('refinery.export') }, async (req) => {
    const ctx = ctxOf(req);
    return db.refineryExport.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { createdAt: 'desc' }, take: 100, omit: { storageKey: true, fileKeyEnc: true }, include: { job: { select: { upload: { select: { fileName: true } } } } } });
  });

  app.post('/refinery/jobs/:id/exports', { preValidation: can('refinery.export'), schema: { params: idParam, body: exportBody } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    if (job.status !== 'completed') throw new AppError('conflict', 'The job has not finished processing');
    if (!canExportKind(ctx, req.body.kind)) throw forbidden('Exporting lead contact details needs permission to view personal data');
    if (req.body.kind === 'qualified' && !job.attestedAt) throw new AppError('conflict', 'Declare the data source before exporting qualified leads');
    const [exp] = await queueExports(app.deps, job.id, ctx.workspaceId, ctx.userId!, [req.body.kind], req.body.format);
    await audit(db, ctx, 'refinery.export_requested', 'refinery_export', exp!.id, { kind: { from: null, to: req.body.kind }, format: { from: null, to: exp!.format } });
    return reply.status(201).send(exp);
  });

  app.get('/refinery/exports/:id/download', { preValidation: can('refinery.export'), schema: { params: idParam } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const e = await db.refineryExport.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { job: { select: { upload: { select: { fileName: true } } } } } });
    if (!e) throw notFound('Export');
    if (!canExportKind(ctx, e.kind)) throw forbidden('Downloading lead contact details needs permission to view personal data');
    if (e.status !== 'ready' || !e.storageKey) throw new AppError('conflict', e.status === 'expired' ? 'This export has expired; generate a new one' : 'This export is not ready');
    if (e.expiresAt < new Date()) throw new AppError('conflict', 'This export has expired; generate a new one');
    const stream = await openStored(config, e.storageKey, e.fileKeyEnc);
    await db.refineryExport.update({ where: { id: e.id }, data: { downloads: { increment: 1 } } });
    await audit(db, ctx, 'refinery.export_downloaded', 'refinery_export', e.id, { kind: { from: null, to: e.kind }, rows: { from: null, to: e.rowCount ?? 0 } });
    const file = REFINERY_EXPORTS[e.kind as RefineryExportKind]?.file ?? e.kind;
    const name = `${file}_${e.createdAt.toISOString().slice(0, 10)}.${e.format}`;
    reply.header('content-disposition', `attachment; filename="${name}"`);
    reply.header('cache-control', 'no-store');
    return reply.type(e.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(stream);
  });

  // ───────── GoHighLevel ─────────

  app.get('/refinery/jobs/:id/ghl/preview', { preValidation: can('refinery.sync'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    const conn = await loadConnection(db, ctx.workspaceId);
    const selected = await db.refineryRecord.findMany({ where: { jobId: job.id, selected: true }, orderBy: { rank: 'asc' } });
    const already = selected.filter((r) => r.ghlStatus === 'created' || r.ghlStatus === 'exists').length;
    const noChannel = selected.filter((r) => permittedChannels(r).length === 0).length;
    const crmLinked = conn ? await db.integrationMapping.count({ where: { connectionId: conn.id, entityType: 'customer', localId: { in: selected.map((r) => r.crmCustomerId).filter((v): v is string => !!v) } } }) : 0;
    let workflows: { id: string; name: string; status?: string }[] | null = null;
    let workflowsNote = 'GoHighLevel is not connected.';
    let customFields: { id: string; name: string }[] = [];
    if (conn?.secretEnc && conn.locationId && ['connected', 'permission_missing'].includes(conn.status)) {
      const ghl = clientFor(conn, config);
      try {
        workflows = (await ghl.listWorkflows(conn.locationId)).workflows.map((w) => ({ id: w.id, name: w.name, status: w.status }));
        workflowsNote = 'The API lists workflows but not their triggers. Open each published workflow in GoHighLevel and confirm none starts on "Contact created" or on the tag below.';
      } catch {
        workflowsNote = 'Workflows could not be listed (the token may lack workflows.readonly). Check them in GoHighLevel before approving.';
      }
      try {
        customFields = (await ghl.listCustomFields(conn.locationId)).customFields.map((f) => ({ id: f.id, name: f.name }));
      } catch {
        customFields = [];
      }
    }
    const sample = selected[0] ? refineryContactBody(selected[0], conn?.locationId ?? 'LOCATION_ID', 'everthere-refined-lead', {}) : null;
    return {
      declared: !!job.attestedAt,
      connection: conn ? { status: conn.status, writesEnabled: config.GHL_WRITES_ENABLED, outboundContacts: syncSettings(conn).outboundContacts } : null,
      selected: selected.length,
      alreadySynced: already,
      noAuthorizedChannel: noChannel,
      linkedInCrm: crmLinked,
      toSend: selected.length - already - noChannel,
      sample: sample ? { ...sample, phone: sample.phone ? maskPhone(sample.phone) : undefined, email: sample.email ? maskEmail(sample.email) : undefined, lastName: sample.lastName ? `${sample.lastName.slice(0, 1)}.` : undefined } : null,
      workflows,
      workflowsNote,
      customFields,
      warnings: [
        'Creating a contact or adding a tag can start GoHighLevel workflows, including calls, texts and emails. This sync starts none itself.',
        'Text messages are marked Do Not Disturb for every contact, because text consent is not captured by the refinery.',
      ],
    };
  });

  app.post('/refinery/jobs/:id/ghl/sync', { preValidation: can('refinery.sync'), schema: { params: idParam, body: refinerySyncInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const job = await loadJob(ctx.workspaceId, req.params.id);
    if (job.status !== 'completed') throw new AppError('conflict', 'The job has not finished processing');
    if (!job.attestedAt) throw new AppError('conflict', 'Declare the data source before sending leads to GoHighLevel');
    const running = await db.refinerySync.count({ where: { jobId: job.id, status: { in: ['queued', 'running'] } } });
    if (running) throw new AppError('conflict', 'A sync is already running for this job');
    const conn = await loadConnection(db, ctx.workspaceId);
    if (!conn) throw new AppError('conflict', 'Connect GoHighLevel first');
    let workflowsSeen: string[] = [];
    try {
      if (conn.secretEnc && conn.locationId) workflowsSeen = (await clientFor(conn, config).listWorkflows(conn.locationId)).workflows.filter((w) => w.status !== 'draft').map((w) => w.name);
    } catch {
      workflowsSeen = [];
    }
    const sync = await db.$transaction(async (tx) => {
      const s = await tx.refinerySync.create({
        data: {
          workspaceId: ctx.workspaceId,
          jobId: job.id,
          tag: req.body.tag,
          fieldMap: req.body.fieldMap,
          campaignCheck: { workflowsReviewed: true, noAutomatedOutreach: true, note: req.body.note, publishedWorkflowsAtApproval: workflowsSeen, approvedAt: new Date().toISOString() },
          approvedById: ctx.userId!,
        },
      });
      const assigned = await tx.refineryRecord.updateMany({
        where: { jobId: job.id, selected: true, OR: [{ ghlStatus: null }, { ghlStatus: { in: ['failed', 'skipped'] } }] },
        data: { ghlStatus: 'pending', ghlSyncId: s.id, ghlError: null },
      });
      await tx.refinerySync.update({ where: { id: s.id }, data: { total: assigned.count } });
      await enqueue(tx, 'refinery.sync', { syncId: s.id }, { workspaceId: ctx.workspaceId, dedupeKey: `refinery.sync:${s.id}` });
      await audit(tx, ctx, 'refinery.ghl_sync_approved', 'refinery_sync', s.id, { records: { from: null, to: assigned.count }, tag: { from: null, to: req.body.tag }, note: { from: null, to: req.body.note } });
      return { ...s, total: assigned.count };
    });
    return reply.status(201).send(sync);
  });

  app.get('/refinery/syncs', { preValidation: can('refinery.view'), schema: { querystring: z.object({ jobId: z.uuid().optional() }) } }, async (req) => {
    const ctx = ctxOf(req);
    return db.refinerySync.findMany({ where: { workspaceId: ctx.workspaceId, ...(req.query.jobId ? { jobId: req.query.jobId } : {}) }, orderBy: { createdAt: 'desc' }, take: 100 });
  });

  app.post('/refinery/syncs/:id/retry', { preValidation: can('refinery.sync'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const s = await db.refinerySync.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!s) throw notFound('Sync');
    if (['queued', 'running'].includes(s.status)) throw new AppError('conflict', 'This sync is still running');
    const n = await db.$transaction(async (tx) => {
      const res = await tx.refineryRecord.updateMany({ where: { ghlSyncId: s.id, ghlStatus: 'failed' }, data: { ghlStatus: 'pending', ghlError: null } });
      await tx.refinerySync.update({ where: { id: s.id }, data: { status: 'queued', error: null, finishedAt: null } });
      await enqueue(tx, 'refinery.sync', { syncId: s.id }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'refinery.ghl_sync_retried', 'refinery_sync', s.id, { records: { from: null, to: res.count } });
      return res.count;
    });
    return { retried: n };
  });

}
