import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { CHANNEL, DEVICE_CATEGORY, SERVICE_CATEGORY, campaignInput, discoveryOpportunityInput, listQuery, sourceInput, spendInput } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, can, ctxOf, systemCtx } from '../http/context.js';
import { AppError, notFound } from '../lib/errors.js';
import { decryptSecret, encryptSecret, randomToken, sha256 } from '../lib/crypto.js';
import { pageArgs } from '../lib/pagination.js';
import { audit, changes } from '../domain/audit.js';
import { createInquiry } from '../domain/customers.js';

const idParam = z.object({ id: z.uuid() });

const sourceReady = (s: { authorizationStatus: string; termsReviewStatus: string }) => s.authorizationStatus === 'approved' && s.termsReviewStatus === 'approved';

export async function sourceRoutes(app: App) {
  const { db, config } = app.deps;

  app.get('/sources', { preValidation: can('campaigns.view', 'discovery.view') }, async (req) => {
    const ctx = ctxOf(req);
    const since = new Date(Date.now() - 30 * 864e5);
    const [sources, leadCounts, discovery] = await Promise.all([
      db.leadSource.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { name: 'asc' } }),
      db.lead.groupBy({ by: ['sourceId'], where: { workspaceId: ctx.workspaceId, createdAt: { gte: since } }, _count: { _all: true } }),
      db.discoveryOpportunity.groupBy({ by: ['sourceId', 'status'], where: { workspaceId: ctx.workspaceId }, _count: { _all: true } }),
    ]);
    return sources.map(({ ingestSecretEnc, ...s }) => ({
      ...s,
      ingestEnabled: !!ingestSecretEnc,
      ready: sourceReady(s),
      leads30d: leadCounts.find((l) => l.sourceId === s.id)?._count._all ?? 0,
      discovery: Object.fromEntries(discovery.filter((d) => d.sourceId === s.id).map((d) => [d.status, d._count._all])),
    }));
  });

  app.post('/sources', { preValidation: can('campaigns.edit'), schema: { body: sourceInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const s = await db.leadSource.create({ data: { ...req.body, workspaceId: ctx.workspaceId } });
    await audit(db, ctx, 'source.created', 'lead_source', s.id);
    return reply.status(201).send(s);
  });

  app.patch('/sources/:id', { preValidation: can('campaigns.edit'), schema: { params: idParam, body: sourceInput.partial() } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await db.leadSource.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!before) throw notFound('Source');
    const s = await db.leadSource.update({ where: { id: before.id }, data: req.body });
    await audit(db, ctx, 'source.updated', 'lead_source', s.id, changes(before, req.body));
    const { ingestSecretEnc: _omit, ...rest } = s;
    return rest;
  });

  /** Issues (or rotates) the signing secret a website form uses to submit inquiries. Shown once. */
  app.post('/sources/:id/ingest-secret', { preValidation: can('integrations.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const s = await db.leadSource.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!s) throw notFound('Source');
    if (!sourceReady(s)) throw new AppError('bad_request', 'Approve the source authorization and terms review first');
    const secret = randomToken(32);
    await db.leadSource.update({ where: { id: s.id }, data: { ingestSecretEnc: encryptSecret(secret, config.ENCRYPTION_KEY) } });
    await audit(db, ctx, 'source.ingest_secret_rotated', 'lead_source', s.id);
    return { secret, endpoint: `${config.APP_ORIGIN}/api/v1/webhooks/inquiries/${s.id}`, signatureHeader: 'x-everthere-signature', algorithm: 'hex(HMAC-SHA256(secret, raw body))' };
  });

  // ── Campaigns & spend ──
  app.get('/campaigns', { preValidation: can('campaigns.view') }, async (req) => {
    const ctx = ctxOf(req);
    const campaigns = await db.campaign.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: [{ active: 'desc' }, { name: 'asc' }], include: { source: { select: { name: true } }, _count: { select: { leads: true } } } });
    const spend = await db.acquisitionSpend.groupBy({ by: ['campaignId'], where: { workspaceId: ctx.workspaceId }, _sum: { amountMinor: true } });
    return campaigns.map((c) => ({ ...c, spendMinor: spend.find((s) => s.campaignId === c.id)?._sum.amountMinor ?? 0 }));
  });

  app.post('/campaigns', { preValidation: can('campaigns.edit'), schema: { body: campaignInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const b = req.body;
    const c = await db.campaign.create({ data: { ...b, workspaceId: ctx.workspaceId, startsOn: b.startsOn ? new Date(b.startsOn) : null, endsOn: b.endsOn ? new Date(b.endsOn) : null } });
    await audit(db, ctx, 'campaign.created', 'campaign', c.id);
    return reply.status(201).send(c);
  });

  app.patch('/campaigns/:id', { preValidation: can('campaigns.edit'), schema: { params: idParam, body: campaignInput.partial() } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await db.campaign.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!before) throw notFound('Campaign');
    const b = req.body;
    const c = await db.campaign.update({ where: { id: before.id }, data: { ...b, startsOn: b.startsOn === undefined ? undefined : b.startsOn && new Date(b.startsOn), endsOn: b.endsOn === undefined ? undefined : b.endsOn && new Date(b.endsOn) } });
    await audit(db, ctx, 'campaign.updated', 'campaign', c.id, changes(before, b));
    return c;
  });

  app.get('/spend', { preValidation: can('campaigns.view'), schema: { querystring: listQuery.extend({ campaignId: z.uuid().optional() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const where: Prisma.AcquisitionSpendWhereInput = { workspaceId: ctx.workspaceId, ...(req.query.campaignId ? { campaignId: req.query.campaignId } : {}) };
    const [items, total] = await Promise.all([
      db.acquisitionSpend.findMany({ where, orderBy: { spentOn: 'desc' }, ...pageArgs(req.query), include: { campaign: { select: { name: true } } } }),
      db.acquisitionSpend.count({ where }),
    ]);
    return { items, total, page: req.query.page, pageSize: req.query.pageSize };
  });

  app.post('/spend', { preValidation: can('campaigns.edit'), schema: { body: spendInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    if (!(await db.campaign.findFirst({ where: { id: req.body.campaignId, workspaceId: ctx.workspaceId } }))) throw notFound('Campaign');
    const s = await db.acquisitionSpend.create({ data: { ...req.body, workspaceId: ctx.workspaceId, spentOn: new Date(req.body.spentOn), createdById: ctx.userId } });
    await audit(db, ctx, 'spend.recorded', 'acquisition_spend', s.id, { amountMinor: { from: null, to: s.amountMinor } });
    return reply.status(201).send(s);
  });

  app.delete('/spend/:id', { preValidation: can('campaigns.edit'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const s = await db.acquisitionSpend.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!s) throw notFound('Spend entry');
    await db.acquisitionSpend.delete({ where: { id: s.id } });
    await audit(db, ctx, 'spend.deleted', 'acquisition_spend', s.id, { amountMinor: { from: s.amountMinor, to: null } });
    return { ok: true };
  });

  // ── Discovery (market demand signals, no personal data) ──
  app.get(
    '/discovery',
    { preValidation: can('discovery.view'), schema: { querystring: listQuery.extend({ sourceId: z.uuid().optional(), category: z.enum(SERVICE_CATEGORY.values).optional(), status: z.enum(['new', 'relevant', 'dismissed', 'converted']).optional(), from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() }) } },
    async (req) => {
      const ctx = ctxOf(req);
      const q = req.query;
      const where: Prisma.DiscoveryOpportunityWhereInput = { workspaceId: ctx.workspaceId };
      if (q.sourceId) where.sourceId = q.sourceId;
      if (q.category) where.serviceCategory = q.category;
      if (q.status) where.status = q.status;
      if (q.q) where.OR = [{ title: { contains: q.q, mode: 'insensitive' } }, { summary: { contains: q.q, mode: 'insensitive' } }];
      if (q.from || q.to) where.createdAt = { gte: q.from ? new Date(q.from) : undefined, lt: q.to ? new Date(q.to) : undefined };
      const [items, total, byStatus] = await Promise.all([
        db.discoveryOpportunity.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(q), include: { source: { select: { name: true } } } }),
        db.discoveryOpportunity.count({ where }),
        db.discoveryOpportunity.groupBy({ by: ['status'], where: { workspaceId: ctx.workspaceId }, _count: { _all: true } }),
      ]);
      return { items, total, page: q.page, pageSize: q.pageSize, counts: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])) };
    },
  );

  app.post('/discovery', { preValidation: can('discovery.review'), schema: { body: discoveryOpportunityInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const source = await db.leadSource.findFirst({ where: { id: req.body.sourceId, workspaceId: ctx.workspaceId } });
    if (!source) throw notFound('Source');
    if (!sourceReady(source)) throw new AppError('bad_request', 'This source has not passed authorization and terms review');
    if (source.serviceCategories.length && !source.serviceCategories.includes(req.body.serviceCategory)) throw new AppError('validation_failed', 'This source is not approved for that service category');
    const existing = await db.discoveryOpportunity.findUnique({ where: { workspaceId_sourceId_externalRef: { workspaceId: ctx.workspaceId, sourceId: source.id, externalRef: req.body.externalRef } } });
    if (existing) return reply.status(200).send({ ...existing, duplicate: true });
    const item = await db.discoveryOpportunity.create({ data: { ...req.body, workspaceId: ctx.workspaceId, postedAt: req.body.postedAt ? new Date(req.body.postedAt) : null } });
    await db.leadSource.update({ where: { id: source.id }, data: { lastSyncAt: new Date(), lastError: null } });
    return reply.status(201).send(item);
  });

  app.post('/discovery/:id/review', { preValidation: can('discovery.review'), schema: { params: idParam, body: z.object({ status: z.enum(['relevant', 'dismissed', 'new']) }) } }, async (req) => {
    const ctx = ctxOf(req);
    const res = await db.discoveryOpportunity.updateMany({ where: { id: req.params.id, workspaceId: ctx.workspaceId, status: { not: 'converted' } }, data: { status: req.body.status, reviewedById: ctx.userId, reviewedAt: new Date() } });
    if (!res.count) throw notFound('Opportunity');
    return { ok: true };
  });

  /** Links a demand signal to an inquiry the customer submitted through an authorized channel. Never creates a contact. */
  app.post('/discovery/:id/link', { preValidation: can('discovery.review'), schema: { params: idParam, body: z.object({ leadId: z.uuid() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const lead = await db.lead.findFirst({ where: { id: req.body.leadId, workspaceId: ctx.workspaceId } });
    if (!lead) throw notFound('Lead');
    if (!['customer_inquiry', 'callback_request'].includes(lead.origin)) throw new AppError('bad_request', 'Only inquiries the customer submitted can be linked');
    const res = await db.discoveryOpportunity.updateMany({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, data: { status: 'converted', linkedLeadId: lead.id, reviewedById: ctx.userId, reviewedAt: new Date() } });
    if (!res.count) throw notFound('Opportunity');
    await audit(db, ctx, 'discovery.linked', 'discovery_opportunity', req.params.id, { leadId: { from: null, to: lead.id } });
    return { ok: true };
  });
}

const webInquiry = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().max(80).default(''),
  phone: z.string().max(40).optional(),
  email: z.string().max(254).optional(),
  state: z.string().length(2).optional(),
  timezone: z.string().max(60).optional(),
  service: z.enum(SERVICE_CATEGORY.values),
  device: z.enum(DEVICE_CATEGORY.values).optional(),
  problem: z.string().max(2000).default(''),
  callbackRequested: z.boolean().default(false),
  preferredCallbackAt: z.iso.datetime({ offset: true }).optional(),
  campaignId: z.uuid().optional(),
  externalRef: z.string().max(120).optional(),
  consent: z.object({
    channels: z.array(z.enum(CHANNEL.values)).min(1),
    text: z.string().min(10).max(2000),
    formUrl: z.url().max(500),
    ip: z.string().max(64).optional(),
    capturedAt: z.iso.datetime({ offset: true }),
  }),
});

/** Public, signed endpoint for customer-submitted inquiries (website forms, callback widgets). */
export async function inquiryWebhookRoutes(app: App) {
  const { db, config } = app.deps;
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 64 * 1024 }, (_req, body, done) => done(null, body));

  app.post('/webhooks/inquiries/:sourceId', { schema: { params: z.object({ sourceId: z.uuid() }) }, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const source = await db.leadSource.findUnique({ where: { id: req.params.sourceId } });
    const raw = req.body as Buffer;
    const sig = String(req.headers['x-everthere-signature'] ?? '');
    if (!source?.ingestSecretEnc || !sourceReady(source) || !/^[a-f0-9]{64}$/.test(sig)) return reply.status(401).send({ error: { code: 'unauthenticated', message: 'Invalid signature' } });
    const expected = createHmac('sha256', decryptSecret(source.ingestSecretEnc, config.ENCRYPTION_KEY)).update(raw).digest();
    if (!timingSafeEqual(expected, Buffer.from(sig, 'hex'))) return reply.status(401).send({ error: { code: 'unauthenticated', message: 'Invalid signature' } });

    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      return reply.status(400).send({ error: { code: 'bad_request', message: 'Body is not JSON' } });
    }
    const parsed = webInquiry.safeParse(json);
    if (!parsed.success) return reply.status(422).send({ error: { code: 'validation_failed', message: 'Invalid inquiry', details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
    const b = parsed.data;
    const ctx = systemCtx(source.workspaceId, 'integration');
    const evidence = `Submitted at ${b.consent.formUrl}${b.consent.ip ? ` from ${b.consent.ip}` : ''}. Consent text: "${b.consent.text}"`;
    // A valid signature does not stop a captured request from being resent: each exact body is accepted once.
    const eventKey = `${source.id}:${sha256(raw)}`;
    if (await db.webhookEvent.findUnique({ where: { provider_eventKey: { provider: 'inquiry', eventKey } } })) {
      return reply.status(200).send({ ok: true, duplicate: true });
    }
    const result = await db.$transaction(async (tx) => {
      await tx.webhookEvent.create({ data: { provider: 'inquiry', eventKey, eventType: 'inquiry', workspaceId: source.workspaceId, payload: { sourceId: source.id }, status: 'processed', processedAt: new Date() } });
      return createInquiry(tx, ctx, {
        firstName: b.firstName,
        lastName: b.lastName,
        phone: b.phone,
        email: b.email,
        state: b.state?.toUpperCase(),
        timezone: b.timezone,
        preferredChannel: b.consent.channels[0]!,
        requestedService: b.service,
        deviceCategory: b.device,
        problemDescription: b.problem,
        callbackRequested: b.callbackRequested,
        preferredCallbackAt: b.preferredCallbackAt,
        origin: b.callbackRequested ? 'callback_request' : 'customer_inquiry',
        sourceId: source.id,
        campaignId: b.campaignId,
        consents: b.consent.channels.map((channel) => ({ channel, purpose: 'callback' as const, status: 'granted' as const, source: 'web_form' as const, evidence, capturedAt: b.consent.capturedAt })),
      });
    });
    await db.leadSource.update({ where: { id: source.id }, data: { lastSyncAt: new Date(), lastError: null } });
    return reply.status(201).send({ ok: true, leadId: result.leadId });
  });
}
