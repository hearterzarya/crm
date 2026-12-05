import { z } from 'zod';
import { LEAD_STATUS, SERVICE_CATEGORY, assignInput, inquiryInput, leadUpdateInput, listQuery, noteInput } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, can, ctxOf, has } from '../http/context.js';
import { AppError, notFound, versionConflict } from '../lib/errors.js';
import { pageArgs, pickSort } from '../lib/pagination.js';
import { audit, changes } from '../domain/audit.js';
import { createInquiry } from '../domain/customers.js';
import { checkEligibility } from '../domain/eligibility.js';
import { enqueue } from '../domain/outbox.js';
import { rescoreLead } from '../domain/scoring.js';
import { fullName, presentContact, primaryOf } from '../domain/present.js';

export const leadFilters = listQuery.extend({
  status: z.union([z.enum(LEAD_STATUS.values), z.array(z.enum(LEAD_STATUS.values))]).optional(),
  assignee: z.union([z.literal('me'), z.literal('unassigned'), z.uuid()]).optional(),
  sourceId: z.uuid().optional(),
  service: z.enum(SERVICE_CATEGORY.values).optional(),
  band: z.enum(['high', 'medium', 'needs_qualification', 'insufficient']).optional(),
  callback: z.enum(['true', 'false']).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});
export type LeadFilters = z.infer<typeof leadFilters>;

const SORTS = ['createdAt', 'score', 'status', 'nextActionAt', 'lastInteractionAt'] as const;
const NULLABLE_SORTS = new Set<string>(['score', 'nextActionAt', 'lastInteractionAt']);

/** Shared by the list endpoint and exports so an export always matches what the user filtered. */
export function leadWhere(workspaceId: string, userId: string, viewAll: boolean, q: LeadFilters): Prisma.LeadWhereInput {
  const where: Prisma.LeadWhereInput = { workspaceId, customer: { anonymizedAt: null } };
  if (!viewAll) where.assignedToId = userId;
  else if (q.assignee === 'me') where.assignedToId = userId;
  else if (q.assignee === 'unassigned') where.assignedToId = null;
  else if (q.assignee) where.assignedToId = q.assignee;
  if (q.status) where.status = { in: Array.isArray(q.status) ? q.status : [q.status] };
  if (q.sourceId) where.sourceId = q.sourceId;
  if (q.service) where.requestedService = q.service;
  if (q.band) where.scoreBand = q.band;
  if (q.callback) where.callbackRequested = q.callback === 'true';
  if (q.from || q.to) where.createdAt = { gte: q.from ? new Date(q.from) : undefined, lt: q.to ? new Date(q.to) : undefined };
  if (q.q) {
    const term = q.q.trim();
    const digits = term.replace(/\D/g, '');
    where.customer = {
      anonymizedAt: null,
      OR: [
        { firstName: { contains: term, mode: 'insensitive' } },
        { lastName: { contains: term, mode: 'insensitive' } },
        { contactMethods: { some: { value: { contains: digits.length >= 4 ? digits : term.toLowerCase() } } } },
      ],
    };
  }
  return where;
}

export async function leadRoutes(app: App) {
  const { db } = app.deps;

  app.get('/leads', { preValidation: can('leads.view_all', 'leads.view_assigned'), schema: { querystring: leadFilters } }, async (req) => {
    const ctx = ctxOf(req);
    const q = req.query;
    const where = leadWhere(ctx.workspaceId, ctx.userId!, has(ctx, 'leads.view_all'), q);
    const sort = pickSort(q.sort, SORTS, 'createdAt');
    const [items, total] = await Promise.all([
      db.lead.findMany({
        where,
        orderBy: [{ [sort]: NULLABLE_SORTS.has(sort) ? { sort: q.dir, nulls: 'last' } : q.dir }, { id: 'desc' }],
        ...pageArgs(q),
        include: {
          customer: { include: { contactMethods: true } },
          assignedTo: { select: { id: true, name: true } },
          source: { select: { id: true, name: true } },
        },
      }),
      db.lead.count({ where }),
    ]);
    const pii = has(ctx, 'customers.view_pii');
    return {
      items: items.map((l) => {
        const phone = primaryOf(l.customer.contactMethods, 'phone');
        const email = primaryOf(l.customer.contactMethods, 'email');
        return {
          id: l.id,
          customerId: l.customerId,
          name: fullName(l.customer),
          phone: phone ? presentContact(phone, pii).value : null,
          email: email ? presentContact(email, pii).value : null,
          state: l.customer.state,
          timezone: l.customer.timezone,
          doNotContact: l.customer.doNotContact,
          status: l.status,
          origin: l.origin,
          requestedService: l.requestedService,
          score: l.score,
          scoreBand: l.scoreBand,
          callbackRequested: l.callbackRequested,
          preferredCallbackAt: l.preferredCallbackAt,
          nextActionAt: l.nextActionAt,
          lastInteractionAt: l.lastInteractionAt,
          assignedTo: l.assignedTo,
          source: l.source,
          createdAt: l.createdAt,
          version: l.version,
        };
      }),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  });

  app.post('/leads', { preValidation: can('leads.edit'), schema: { body: inquiryInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    if (req.body.consents.length && !has(ctx, 'consent.record')) throw new AppError('forbidden', 'You cannot record consent evidence');
    const result = await db.$transaction((tx) => createInquiry(tx, ctx, req.body));
    return reply.status(201).send(result);
  });

  app.get('/leads/:id', { preValidation: can('leads.view_all', 'leads.view_assigned'), schema: { params: z.object({ id: z.uuid() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const lead = await db.lead.findFirst({
      where: { id: req.params.id, workspaceId: ctx.workspaceId, ...(has(ctx, 'leads.view_all') ? {} : { assignedToId: ctx.userId }) },
      include: {
        customer: { include: { contactMethods: true } },
        assignedTo: { select: { id: true, name: true } },
        source: { select: { id: true, name: true, kind: true } },
        campaign: { select: { id: true, name: true } },
        scores: { orderBy: { calculatedAt: 'desc' }, take: 10 },
      },
    });
    if (!lead) throw notFound('Lead');
    const [phone, email] = await Promise.all([
      checkEligibility(db, ctx.workspaceId, lead.customerId, { channel: 'phone', service: lead.requestedService, at: new Date() }),
      checkEligibility(db, ctx.workspaceId, lead.customerId, { channel: 'email', service: lead.requestedService }),
    ]);
    const pii = has(ctx, 'customers.view_pii');
    return {
      ...lead,
      customer: { ...lead.customer, contactMethods: lead.customer.contactMethods.map((m) => presentContact(m, pii)) },
      eligibility: { phone, email },
    };
  });

  app.patch('/leads/:id', { preValidation: can('leads.edit'), schema: { params: z.object({ id: z.uuid() }), body: leadUpdateInput } }, async (req) => {
    const ctx = ctxOf(req);
    const { version, ...patch } = req.body;
    if (patch.status === 'do_not_contact') throw new AppError('bad_request', 'Use the opt-out action to record a Do Not Contact request');
    return db.$transaction(async (tx) => {
      const lead = await tx.lead.findFirst({
        where: { id: req.params.id, workspaceId: ctx.workspaceId, ...(has(ctx, 'leads.view_all') ? {} : { assignedToId: ctx.userId }) },
      });
      if (!lead) throw notFound('Lead');
      if (lead.status === 'do_not_contact' && patch.status) throw new AppError('bad_request', 'This lead is under a Do Not Contact restriction');
      const data = {
        ...patch,
        preferredCallbackAt: patch.preferredCallbackAt === undefined ? undefined : patch.preferredCallbackAt && new Date(patch.preferredCallbackAt),
        nextActionAt: patch.nextActionAt === undefined ? undefined : patch.nextActionAt && new Date(patch.nextActionAt),
        closedAt: patch.status === 'closed_won' || patch.status === 'closed_lost' ? new Date() : undefined,
      };
      const res = await tx.lead.updateMany({ where: { id: lead.id, version }, data: { ...data, version: { increment: 1 } } });
      if (res.count === 0) throw versionConflict();
      await rescoreLead(tx, ctx.workspaceId, lead.id, 'lead_updated');
      if (patch.status && patch.status !== lead.status) {
        await enqueue(tx, 'workflow.trigger', { trigger: 'lead.status_changed', leadId: lead.id, from: lead.status, to: patch.status, depth: 0 }, { workspaceId: ctx.workspaceId });
      }
      await audit(tx, ctx, 'lead.updated', 'lead', lead.id, changes(lead, patch));
      return tx.lead.findUniqueOrThrow({ where: { id: lead.id } });
    });
  });

  /** Bulk-safe assignment: each lead passes the same eligibility gate as a single assignment. */
  app.post('/leads/assign', { preValidation: can('leads.assign'), schema: { body: assignInput } }, async (req) => {
    const ctx = ctxOf(req);
    const { leadIds, assigneeId } = req.body;
    if (assigneeId) {
      const assignee = await db.user.findFirst({ where: { id: assigneeId, workspaceId: ctx.workspaceId, status: 'active' } });
      if (!assignee) throw notFound('Agent');
    }
    const leads = await db.lead.findMany({ where: { id: { in: leadIds }, workspaceId: ctx.workspaceId } });
    const assigned: string[] = [];
    const skipped: { leadId: string; reasons: string[] }[] = [];
    for (const lead of leads) {
      if (assigneeId) {
        const e = await checkEligibility(db, ctx.workspaceId, lead.customerId, { channel: 'phone', service: lead.requestedService });
        if (!e.eligible) {
          skipped.push({ leadId: lead.id, reasons: e.checks.filter((c) => !c.ok).map((c) => c.message) });
          continue;
        }
      }
      await db.$transaction(async (tx) => {
        await tx.lead.update({ where: { id: lead.id }, data: { assignedToId: assigneeId, version: { increment: 1 } } });
        if (assigneeId) {
          await tx.task.updateMany({ where: { leadId: lead.id, type: 'callback', status: 'open', assigneeId: null }, data: { assigneeId } });
          await tx.notification.create({
            data: { workspaceId: ctx.workspaceId, userId: assigneeId, type: 'lead.assigned', title: 'New lead assigned to you', link: `/leads?open=${lead.id}` },
          });
          await enqueue(tx, 'workflow.trigger', { trigger: 'lead.assigned', leadId: lead.id, depth: 0 }, { workspaceId: ctx.workspaceId });
        }
        await audit(tx, ctx, 'lead.assigned', 'lead', lead.id, { assignedToId: { from: lead.assignedToId, to: assigneeId } });
      });
      assigned.push(lead.id);
    }
    const missing = leadIds.filter((id) => !leads.some((l) => l.id === id));
    return { assigned, skipped, missing };
  });

  app.post('/leads/:id/notes', { preValidation: can('leads.edit'), schema: { params: z.object({ id: z.uuid() }), body: noteInput.omit({ leadId: true }) } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const lead = await db.lead.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId, ...(has(ctx, 'leads.view_all') ? {} : { assignedToId: ctx.userId }) } });
    if (!lead) throw notFound('Lead');
    const note = await db.customerNote.create({
      data: { workspaceId: ctx.workspaceId, customerId: lead.customerId, leadId: lead.id, authorId: ctx.userId!, body: req.body.body },
    });
    await db.lead.update({ where: { id: lead.id }, data: { lastInteractionAt: new Date() } });
    return reply.status(201).send(note);
  });

  app.post('/leads/:id/mark-duplicate', { preValidation: can('leads.edit'), schema: { params: z.object({ id: z.uuid() }), body: z.object({ duplicateOfId: z.uuid() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const [lead, original] = await Promise.all([
      db.lead.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } }),
      db.lead.findFirst({ where: { id: req.body.duplicateOfId, workspaceId: ctx.workspaceId } }),
    ]);
    if (!lead || !original) throw notFound('Lead');
    if (lead.id === original.id) throw new AppError('bad_request', 'A lead cannot duplicate itself');
    await db.$transaction([
      db.lead.update({ where: { id: lead.id }, data: { status: 'duplicate', duplicateOfId: original.id, version: { increment: 1 } } }),
      db.task.updateMany({ where: { leadId: lead.id, status: 'open' }, data: { status: 'cancelled' } }),
    ]);
    await audit(db, ctx, 'lead.marked_duplicate', 'lead', lead.id, { duplicateOfId: { from: null, to: original.id } });
    return { ok: true };
  });

  /** Potential duplicates: other leads for the same customer, plus customers sharing a contact value. */
  app.get('/leads/:id/duplicates', { preValidation: can('leads.view_all'), schema: { params: z.object({ id: z.uuid() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const lead = await db.lead.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { customer: { include: { contactMethods: true } } } });
    if (!lead) throw notFound('Lead');
    const values = lead.customer.contactMethods.map((m) => m.value);
    const [sameCustomer, sharedContact] = await Promise.all([
      db.lead.findMany({ where: { customerId: lead.customerId, id: { not: lead.id } }, select: { id: true, status: true, requestedService: true, createdAt: true } }),
      db.customer.findMany({
        where: { workspaceId: ctx.workspaceId, id: { not: lead.customerId }, anonymizedAt: null, contactMethods: { some: { value: { in: values } } } },
        select: { id: true, firstName: true, lastName: true, createdAt: true },
      }),
    ]);
    return { sameCustomer, sharedContact };
  });
}
