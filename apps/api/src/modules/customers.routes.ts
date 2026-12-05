import { z } from 'zod';
import { consentInput, contactMethodInput, customerUpdateInput, liftSuppressionInput, listQuery, noteInput, suppressionInput, normalizeEmail, normalizePhone } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, type Ctx, can, ctxOf, has } from '../http/context.js';
import { AppError, notFound, versionConflict } from '../lib/errors.js';
import { pageArgs, pickSort } from '../lib/pagination.js';
import { audit, changes } from '../domain/audit.js';
import { optOut } from '../domain/customers.js';
import { checkEligibility } from '../domain/eligibility.js';
import { enqueue } from '../domain/outbox.js';
import { fullName, presentContact, primaryOf } from '../domain/present.js';
import type { Tx } from '../db.js';

const idParam = z.object({ id: z.uuid() });

/**
 * Sales agents may only open customers connected to their own leads, tasks, tickets or appointments.
 * Managers and support staff (who open tickets for any caller) see every customer.
 */
export async function visibleCustomer(db: Tx, ctx: Ctx, id: string) {
  const scoped: Prisma.CustomerWhereInput = has(ctx, 'leads.view_all') || has(ctx, 'tickets.edit')
    ? {}
    : {
        OR: [
          { leads: { some: { assignedToId: ctx.userId } } },
          { tasks: { some: { assigneeId: ctx.userId } } },
          { tickets: { some: { assignedToId: ctx.userId } } },
          { appointments: { some: { agentId: ctx.userId! } } },
        ],
      };
  const customer = await db.customer.findFirst({ where: { id, workspaceId: ctx.workspaceId, ...scoped } });
  if (!customer) throw notFound('Customer');
  return customer;
}

export async function customerRoutes(app: App) {
  const { db } = app.deps;

  app.get('/customers', { preValidation: can('customers.view'), schema: { querystring: listQuery.extend({ dnc: z.enum(['true', 'false']).optional() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const q = req.query;
    const where: Prisma.CustomerWhereInput = { workspaceId: ctx.workspaceId, anonymizedAt: null };
    if (!has(ctx, 'leads.view_all') && !has(ctx, 'tickets.edit')) {
      where.OR = [{ leads: { some: { assignedToId: ctx.userId } } }, { tickets: { some: { assignedToId: ctx.userId } } }];
    }
    if (q.dnc) where.doNotContact = q.dnc === 'true';
    if (q.q) {
      const digits = q.q.replace(/\D/g, '');
      where.AND = [
        {
          OR: [
            { firstName: { contains: q.q, mode: 'insensitive' } },
            { lastName: { contains: q.q, mode: 'insensitive' } },
            { contactMethods: { some: { value: { contains: digits.length >= 4 ? digits : q.q.toLowerCase() } } } },
          ],
        },
      ];
    }
    const sort = pickSort(q.sort, ['createdAt', 'lastName', 'updatedAt'] as const, 'createdAt');
    const [items, total] = await Promise.all([
      db.customer.findMany({
        where,
        orderBy: [{ [sort]: q.dir }, { id: 'desc' }],
        ...pageArgs(q),
        include: {
          contactMethods: true,
          _count: { select: { leads: true, tickets: true, payments: true } },
          memberships: { where: { status: 'active' }, select: { id: true } },
        },
      }),
      db.customer.count({ where }),
    ]);
    const pii = has(ctx, 'customers.view_pii');
    return {
      items: items.map((c) => {
        const phone = primaryOf(c.contactMethods, 'phone');
        const email = primaryOf(c.contactMethods, 'email');
        return {
          id: c.id,
          name: fullName(c),
          phone: phone ? presentContact(phone, pii).value : null,
          email: email ? presentContact(email, pii).value : null,
          state: c.state,
          doNotContact: c.doNotContact,
          leads: c._count.leads,
          tickets: c._count.tickets,
          payments: c._count.payments,
          activeMembership: c.memberships.length > 0,
          createdAt: c.createdAt,
        };
      }),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  });

  app.get('/customers/:id', { preValidation: can('customers.view'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    await visibleCustomer(db, ctx, req.params.id);
    const c = await db.customer.findUniqueOrThrow({
      where: { id: req.params.id },
      include: {
        contactMethods: true,
        consents: { orderBy: { capturedAt: 'desc' } },
        suppressions: { orderBy: { createdAt: 'desc' } },
        leads: { orderBy: { createdAt: 'desc' }, include: { assignedTo: { select: { id: true, name: true } }, source: { select: { name: true } } } },
        opportunities: { orderBy: { createdAt: 'desc' } },
        calls: { orderBy: { startedAt: 'desc' }, take: 50 },
        appointments: { orderBy: { startsAt: 'desc' }, take: 50 },
        tasks: { orderBy: { createdAt: 'desc' }, take: 50 },
        tickets: { orderBy: { createdAt: 'desc' } },
        payments: has(ctx, 'payments.view') ? { orderBy: { createdAt: 'desc' }, include: { refunds: true } } : false,
        memberships: has(ctx, 'memberships.view') ? { include: { plan: true } } : false,
        notes: { orderBy: { createdAt: 'desc' }, take: 100 },
      },
    });
    const userIds = [...new Set([...c.notes.map((n) => n.authorId), ...c.calls.map((x) => x.agentId), ...c.appointments.map((a) => a.agentId), ...c.tasks.map((t) => t.assigneeId), ...c.tickets.map((t) => t.assignedToId)].filter(Boolean) as string[])];
    const [users, mappings, phone, email] = await Promise.all([
      db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }),
      db.integrationMapping.findMany({ where: { workspaceId: ctx.workspaceId, localId: c.id }, select: { entityType: true, remoteId: true, lastSyncedAt: true } }),
      checkEligibility(db, ctx.workspaceId, c.id, { channel: 'phone', at: new Date() }),
      checkEligibility(db, ctx.workspaceId, c.id, { channel: 'email' }),
    ]);
    const pii = has(ctx, 'customers.view_pii');
    return {
      ...c,
      contactMethods: c.contactMethods.map((m) => presentContact(m, pii)),
      consents: c.consents.map((x) => ({ ...x, evidence: pii ? x.evidence : '[restricted]' })),
      suppressions: c.suppressions.map((s) => ({ ...s, value: s.value && !pii ? '[restricted]' : s.value })),
      users,
      ghl: mappings,
      eligibility: { phone, email },
    };
  });

  app.get('/customers/:id/timeline', { preValidation: can('customers.view'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    await visibleCustomer(db, ctx, req.params.id);
    const customerId = req.params.id;
    const leadIds = (await db.lead.findMany({ where: { customerId }, select: { id: true } })).map((l) => l.id);
    const oppIds = (await db.opportunity.findMany({ where: { customerId }, select: { id: true } })).map((o) => o.id);
    const ticketIds = (await db.supportTicket.findMany({ where: { customerId }, select: { id: true } })).map((t) => t.id);
    const [logs, calls, stageMoves, ticketEvents, notes, consents] = await Promise.all([
      db.auditLog.findMany({
        where: { workspaceId: ctx.workspaceId, entityId: { in: [customerId, ...leadIds, ...oppIds] } },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      db.callActivity.findMany({ where: { customerId }, orderBy: { startedAt: 'desc' }, take: 100 }),
      db.opportunityStageHistory.findMany({ where: { opportunityId: { in: oppIds } }, orderBy: { changedAt: 'desc' }, take: 100 }),
      db.ticketEvent.findMany({ where: { ticketId: { in: ticketIds } }, orderBy: { createdAt: 'desc' }, take: 100 }),
      db.customerNote.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' }, take: 100 }),
      db.consentRecord.findMany({ where: { customerId }, orderBy: { capturedAt: 'desc' }, take: 100 }),
    ]);
    const actors = await db.user.findMany({
      where: { id: { in: [...logs.map((l) => l.actorId), ...calls.map((c) => c.agentId), ...stageMoves.map((s) => s.actorId), ...ticketEvents.map((t) => t.actorId), ...notes.map((n) => n.authorId)].filter(Boolean) as string[] } },
      select: { id: true, name: true },
    });
    const who = (id: string | null, fallback = 'System') => actors.find((a) => a.id === id)?.name ?? fallback;
    const events = [
      ...logs.map((l) => ({ id: l.id, at: l.createdAt, type: l.action, actor: who(l.actorId, l.actorType === 'integration' ? 'GoHighLevel' : 'System'), source: l.actorType, entity: { type: l.entityType, id: l.entityId }, changes: l.changes })),
      ...calls.map((c) => ({ id: c.id, at: c.startedAt, type: 'call', actor: who(c.agentId, c.source === 'ghl' ? 'GoHighLevel' : 'System'), source: c.source, entity: { type: 'call', id: c.id }, changes: { disposition: c.disposition, direction: c.direction, durationSec: c.durationSec } })),
      ...stageMoves.map((s) => ({ id: s.id, at: s.changedAt, type: 'opportunity.stage_changed', actor: who(s.actorId, s.source === 'ghl' ? 'GoHighLevel' : 'System'), source: s.source, entity: { type: 'opportunity', id: s.opportunityId }, changes: { from: s.fromStage, to: s.toStage } })),
      ...ticketEvents.map((t) => ({ id: t.id, at: t.createdAt, type: `ticket.${t.type}`, actor: who(t.actorId), source: 'user', entity: { type: 'ticket', id: t.ticketId }, changes: { from: t.fromValue, to: t.toValue } })),
      ...notes.map((n) => ({ id: n.id, at: n.createdAt, type: 'note', actor: who(n.authorId), source: 'user', entity: { type: 'note', id: n.id }, changes: { body: n.body } })),
      ...consents.map((c) => ({ id: c.id, at: c.capturedAt, type: `consent.${c.status}`, actor: who(c.capturedById, c.source === 'ghl' ? 'GoHighLevel' : 'Customer'), source: c.source, entity: { type: 'consent', id: c.id }, changes: { channel: c.channel, purpose: c.purpose } })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());
    return { items: events.slice(0, 300) };
  });

  app.patch('/customers/:id', { preValidation: can('customers.edit'), schema: { params: idParam, body: customerUpdateInput.extend({ version: z.number().int() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await visibleCustomer(db, ctx, req.params.id);
    const { version, ...patch } = req.body;
    const res = await db.customer.updateMany({ where: { id: before.id, version }, data: { ...patch, version: { increment: 1 } } });
    if (res.count === 0) throw versionConflict();
    await db.$transaction(async (tx) => {
      await audit(tx, ctx, 'customer.updated', 'customer', before.id, changes(before, patch));
      await enqueue(tx, 'ghl.contact.push', { customerId: before.id }, { workspaceId: ctx.workspaceId, dedupeKey: `ghl.contact.push:${before.id}` });
    });
    return db.customer.findUniqueOrThrow({ where: { id: before.id } });
  });

  app.post('/customers/:id/contact-methods', { preValidation: can('customers.edit'), schema: { params: idParam, body: contactMethodInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const customer = await visibleCustomer(db, ctx, req.params.id);
    const value = req.body.type === 'phone' ? normalizePhone(req.body.value) : normalizeEmail(req.body.value);
    if (!value) throw new AppError('validation_failed', `That ${req.body.type} is not valid`);
    const clash = await db.customerContactMethod.findFirst({ where: { workspaceId: ctx.workspaceId, type: req.body.type, value, customerId: { not: customer.id } } });
    if (clash) throw new AppError('conflict', `That ${req.body.type} belongs to another customer record. Review the possible duplicate first.`, { customerId: clash.customerId });
    const created = await db.$transaction(async (tx) => {
      if (req.body.isPrimary) await tx.customerContactMethod.updateMany({ where: { customerId: customer.id, type: req.body.type }, data: { isPrimary: false } });
      const m = await tx.customerContactMethod.create({ data: { workspaceId: ctx.workspaceId, customerId: customer.id, type: req.body.type, value, isPrimary: req.body.isPrimary } });
      await audit(tx, ctx, 'customer.contact_added', 'customer', customer.id, { [req.body.type]: '[changed]' });
      return m;
    });
    return reply.status(201).send(presentContact(created, has(ctx, 'customers.view_pii')));
  });

  /** Marks a contact value as validated (e.g. the customer confirmed it on a call). Validity is not consent. */
  app.post('/customers/:id/contact-methods/:methodId/verify', { preValidation: can('customers.edit'), schema: { params: z.object({ id: z.uuid(), methodId: z.uuid() }) } }, async (req) => {
    const ctx = ctxOf(req);
    await visibleCustomer(db, ctx, req.params.id);
    const res = await db.customerContactMethod.updateMany({ where: { id: req.params.methodId, customerId: req.params.id }, data: { verifiedAt: new Date() } });
    if (!res.count) throw notFound('Contact method');
    await audit(db, ctx, 'customer.contact_verified', 'customer', req.params.id);
    return { ok: true };
  });

  app.post('/customers/:id/consents', { preValidation: can('consent.record'), schema: { params: idParam, body: consentInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const customer = await visibleCustomer(db, ctx, req.params.id);
    if (customer.doNotContact && req.body.status === 'granted') {
      throw new AppError('bad_request', 'This customer is under a Do Not Contact restriction. A manager must lift it before new consent can be recorded.');
    }
    const record = await db.$transaction(async (tx) => {
      const r = await tx.consentRecord.create({ data: { workspaceId: ctx.workspaceId, customerId: customer.id, ...req.body, capturedAt: new Date(req.body.capturedAt), capturedById: ctx.userId } });
      await audit(tx, ctx, `consent.${req.body.status}`, 'customer', customer.id, { channel: { from: null, to: req.body.channel }, purpose: { from: null, to: req.body.purpose } });
      return r;
    });
    return reply.status(201).send(record);
  });

  app.post('/customers/:id/opt-out', { preValidation: can('suppression.add'), schema: { params: idParam, body: z.object({ note: z.string().max(500).default('') }) } }, async (req) => {
    const ctx = ctxOf(req);
    await visibleCustomer(db, ctx, req.params.id);
    await db.$transaction((tx) => optOut(tx, ctx, req.params.id, 'opt_out', req.body.note, 'customer_request'));
    return { ok: true };
  });

  app.post('/customers/:id/notes', { preValidation: can('customers.edit', 'leads.edit', 'tickets.edit'), schema: { params: idParam, body: noteInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    await visibleCustomer(db, ctx, req.params.id);
    const note = await db.customerNote.create({ data: { workspaceId: ctx.workspaceId, customerId: req.params.id, leadId: req.body.leadId ?? null, authorId: ctx.userId!, body: req.body.body } });
    return reply.status(201).send(note);
  });

  /** Data-subject deletion: removes personal data, keeps financial and suppression records the business must retain. */
  app.post('/customers/:id/anonymize', { preValidation: can('customers.delete'), schema: { params: idParam, body: z.object({ confirm: z.literal('ANONYMIZE') }) } }, async (req) => {
    const ctx = ctxOf(req);
    const customer = await visibleCustomer(db, ctx, req.params.id);
    await db.$transaction(async (tx) => {
      await tx.customerContactMethod.deleteMany({ where: { customerId: customer.id } });
      await tx.customerNote.deleteMany({ where: { customerId: customer.id } });
      await tx.lead.updateMany({ where: { customerId: customer.id }, data: { problemDescription: '', serviceInterest: null } });
      await tx.supportTicket.updateMany({ where: { customerId: customer.id }, data: { description: '', feedback: null } });
      await tx.customer.update({ where: { id: customer.id }, data: { firstName: 'Deleted', lastName: 'customer', state: null, tags: [], doNotContact: true, anonymizedAt: new Date() } });
      await audit(tx, ctx, 'customer.anonymized', 'customer', customer.id);
    });
    return { ok: true };
  });

  // ── Suppression list ──
  app.get('/suppressions', { preValidation: can('suppression.add', 'suppression.lift'), schema: { querystring: listQuery.extend({ active: z.enum(['true', 'false']).default('true') }) } }, async (req) => {
    const ctx = ctxOf(req);
    const where: Prisma.SuppressionRecordWhereInput = { workspaceId: ctx.workspaceId, liftedAt: req.query.active === 'true' ? null : { not: null } };
    const [items, total] = await Promise.all([
      db.suppressionRecord.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(req.query), include: { customer: { select: { id: true, firstName: true, lastName: true } } } }),
      db.suppressionRecord.count({ where }),
    ]);
    const pii = has(ctx, 'customers.view_pii');
    return { items: items.map((s) => ({ ...s, value: s.value && !pii ? (s.scope === 'phone' ? `•••${s.value.slice(-4)}` : '[restricted]') : s.value })), total, page: req.query.page, pageSize: req.query.pageSize };
  });

  app.post('/suppressions', { preValidation: can('suppression.add'), schema: { body: suppressionInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const { scope, reason, note } = req.body;
    if (scope === 'customer') {
      if (!req.body.customerId) throw new AppError('validation_failed', 'customerId is required');
      await visibleCustomer(db, ctx, req.body.customerId);
      await db.$transaction((tx) => optOut(tx, ctx, req.body.customerId!, reason, note, 'agent'));
      return reply.status(201).send({ ok: true });
    }
    const value = scope === 'phone' ? normalizePhone(req.body.value ?? '') : normalizeEmail(req.body.value ?? '');
    if (!value) throw new AppError('validation_failed', `Enter a valid ${scope}`);
    const owner = await db.customerContactMethod.findFirst({ where: { workspaceId: ctx.workspaceId, type: scope, value } });
    await db.$transaction(async (tx) => {
      if (owner) await optOut(tx, ctx, owner.customerId, reason, note, 'agent');
      else {
        const rec = await tx.suppressionRecord.create({ data: { workspaceId: ctx.workspaceId, scope, value, reason, source: 'agent', note, createdById: ctx.userId } });
        await audit(tx, ctx, 'suppression.added', 'suppression', rec.id, { scope: { from: null, to: scope } });
      }
    });
    return reply.status(201).send({ ok: true });
  });

  app.post('/suppressions/:id/lift', { preValidation: can('suppression.lift'), schema: { params: idParam, body: liftSuppressionInput } }, async (req) => {
    const ctx = ctxOf(req);
    const rec = await db.suppressionRecord.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId, liftedAt: null } });
    if (!rec) throw notFound('Active restriction');
    await db.$transaction(async (tx) => {
      await tx.suppressionRecord.update({ where: { id: rec.id }, data: { liftedAt: new Date(), liftedById: ctx.userId, liftReason: req.body.reason } });
      if (rec.customerId) {
        const remaining = await tx.suppressionRecord.count({ where: { customerId: rec.customerId, scope: 'customer', liftedAt: null } });
        if (rec.scope === 'customer' && remaining === 0) await tx.customer.update({ where: { id: rec.customerId }, data: { doNotContact: false, version: { increment: 1 } } });
      }
      await audit(tx, ctx, 'suppression.lifted', 'suppression', rec.id, { reason: { from: null, to: req.body.reason } });
    });
    return { ok: true };
  });

  app.get('/conflicts', { preValidation: can('leads.view_all', 'integrations.manage') }, async (req) => {
    const ctx = ctxOf(req);
    return db.syncConflict.findMany({ where: { workspaceId: ctx.workspaceId, status: 'open' }, orderBy: { createdAt: 'desc' }, take: 100 });
  });

  app.post('/conflicts/:id/resolve', { preValidation: can('leads.edit', 'integrations.manage'), schema: { params: idParam, body: z.object({ resolution: z.string().min(3).max(500), dismiss: z.boolean().default(false) }) } }, async (req) => {
    const ctx = ctxOf(req);
    const res = await db.syncConflict.updateMany({
      where: { id: req.params.id, workspaceId: ctx.workspaceId, status: 'open' },
      data: { status: req.body.dismiss ? 'dismissed' : 'resolved', resolution: req.body.resolution, resolvedById: ctx.userId, resolvedAt: new Date() },
    });
    if (!res.count) throw notFound('Open conflict');
    await audit(db, ctx, 'conflict.resolved', 'sync_conflict', req.params.id, { resolution: { from: null, to: req.body.resolution } });
    return { ok: true };
  });
}
