import { z } from 'zod';
import { TICKET_STATUS, listQuery, ticketInput, ticketUpdateInput } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, can, ctxOf, has } from '../http/context.js';
import { AppError, notFound, versionConflict } from '../lib/errors.js';
import { pageArgs } from '../lib/pagination.js';
import { audit } from '../domain/audit.js';
import { enqueue } from '../domain/outbox.js';
import { fullName } from '../domain/present.js';
import { visibleCustomer } from './customers.routes.js';

const idParam = z.object({ id: z.uuid() });
const CLOSED = new Set(['resolved', 'closed', 'cancelled']);

export async function ticketRoutes(app: App) {
  const { db } = app.deps;
  const scope = (ctx: ReturnType<typeof ctxOf>): Prisma.SupportTicketWhereInput =>
    has(ctx, 'leads.view_all') || has(ctx, 'users.manage') ? { workspaceId: ctx.workspaceId } : { workspaceId: ctx.workspaceId, OR: [{ assignedToId: ctx.userId }, { assignedToId: null }] };

  app.get(
    '/tickets',
    { preValidation: can('tickets.view'), schema: { querystring: listQuery.extend({ status: z.enum([...TICKET_STATUS.values, 'active']).default('active'), assignee: z.union([z.literal('me'), z.literal('unassigned'), z.uuid()]).optional(), customerId: z.uuid().optional() }) } },
    async (req) => {
      const ctx = ctxOf(req);
      const q = req.query;
      const where: Prisma.SupportTicketWhereInput = { ...scope(ctx), status: q.status === 'active' ? { notIn: [...CLOSED] } : q.status };
      if (q.assignee === 'me') where.assignedToId = ctx.userId;
      else if (q.assignee === 'unassigned') where.assignedToId = null;
      else if (q.assignee) where.assignedToId = q.assignee;
      if (q.customerId) where.customerId = q.customerId;
      if (q.q) where.issueSummary = { contains: q.q, mode: 'insensitive' };
      const [items, total] = await Promise.all([
        db.supportTicket.findMany({ where, orderBy: [{ createdAt: q.dir }], ...pageArgs(q), include: { customer: { select: { id: true, firstName: true, lastName: true } } } }),
        db.supportTicket.count({ where }),
      ]);
      const users = await db.user.findMany({ where: { id: { in: items.map((t) => t.assignedToId).filter(Boolean) as string[] } }, select: { id: true, name: true } });
      return { items: items.map((t) => ({ ...t, customerName: fullName(t.customer), assignee: users.find((u) => u.id === t.assignedToId) ?? null })), total, page: q.page, pageSize: q.pageSize };
    },
  );

  app.post('/tickets', { preValidation: can('tickets.edit'), schema: { body: ticketInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    await visibleCustomer(db, ctx, req.body.customerId);
    const ticket = await db.$transaction(async (tx) => {
      // Serialize numbering per workspace so ticket numbers stay gap-free and unique.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`tickets:${ctx.workspaceId}`}))`;
      const { _max } = await tx.supportTicket.aggregate({ where: { workspaceId: ctx.workspaceId }, _max: { number: true } });
      const t = await tx.supportTicket.create({
        data: { ...req.body, workspaceId: ctx.workspaceId, number: (_max.number ?? 1000) + 1, status: req.body.assignedToId ? 'assigned' : 'open' },
      });
      await tx.ticketEvent.create({ data: { ticketId: t.id, type: 'created', toValue: t.status, actorId: ctx.userId } });
      await enqueue(tx, 'workflow.trigger', { trigger: 'ticket.created', ticketId: t.id, depth: 0 }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'ticket.created', 'ticket', t.id);
      return t;
    });
    return reply.status(201).send(ticket);
  });

  app.get('/tickets/:id', { preValidation: can('tickets.view'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const t = await db.supportTicket.findFirst({
      where: { id: req.params.id, ...scope(ctx) },
      include: { events: { orderBy: { createdAt: 'asc' } }, customer: { select: { id: true, firstName: true, lastName: true, doNotContact: true } } },
    });
    if (!t) throw notFound('Ticket');
    const actors = await db.user.findMany({ where: { id: { in: [...t.events.map((e) => e.actorId), t.assignedToId].filter(Boolean) as string[] } }, select: { id: true, name: true } });
    return { ...t, actors };
  });

  app.patch('/tickets/:id', { preValidation: can('tickets.edit'), schema: { params: idParam, body: ticketUpdateInput } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await db.supportTicket.findFirst({ where: { id: req.params.id, ...scope(ctx) } });
    if (!before) throw notFound('Ticket');
    const { version, ...patch } = req.body;
    if (patch.status && ['resolved', 'closed'].includes(patch.status) && !(patch.resolution ?? before.resolution)) {
      throw new AppError('validation_failed', 'Record the resolution before resolving the ticket');
    }
    if (patch.remoteSessionAuthorized && !(patch.authorizationNote ?? before.authorizationNote)) {
      throw new AppError('validation_failed', 'Describe how the customer authorized the remote session (who, when, which tool)');
    }
    return db.$transaction(async (tx) => {
      const now = new Date();
      const res = await tx.supportTicket.updateMany({
        where: { id: before.id, version },
        data: {
          ...patch,
          status: patch.status ?? (patch.assignedToId && before.status === 'open' ? 'assigned' : undefined),
          resolvedAt: patch.status && ['resolved', 'closed'].includes(patch.status) && !before.resolvedAt ? now : undefined,
          firstResponseAt: !before.firstResponseAt && patch.status && patch.status !== 'open' ? now : undefined,
          version: { increment: 1 },
        },
      });
      if (!res.count) throw versionConflict();
      const events: Prisma.TicketEventCreateManyInput[] = [];
      if (patch.status && patch.status !== before.status) events.push({ ticketId: before.id, type: 'status', fromValue: before.status, toValue: patch.status, actorId: ctx.userId });
      if (patch.assignedToId !== undefined && patch.assignedToId !== before.assignedToId) events.push({ ticketId: before.id, type: 'assigned', fromValue: before.assignedToId, toValue: patch.assignedToId, actorId: ctx.userId });
      if (patch.remoteSessionAuthorized !== undefined && patch.remoteSessionAuthorized !== before.remoteSessionAuthorized) events.push({ ticketId: before.id, type: 'authorization', toValue: String(patch.remoteSessionAuthorized), body: patch.authorizationNote ?? null, actorId: ctx.userId });
      if (patch.satisfactionScore != null) events.push({ ticketId: before.id, type: 'feedback', toValue: String(patch.satisfactionScore), body: patch.feedback ?? null, actorId: ctx.userId });
      if (events.length) await tx.ticketEvent.createMany({ data: events });
      if (patch.assignedToId && patch.assignedToId !== before.assignedToId) {
        await tx.notification.create({ data: { workspaceId: ctx.workspaceId, userId: patch.assignedToId, type: 'ticket.assigned', title: `Ticket #${before.number} assigned to you`, link: `/tickets?open=${before.id}` } });
      }
      if (patch.status === 'resolved' && before.status !== 'resolved') await enqueue(tx, 'workflow.trigger', { trigger: 'ticket.resolved', ticketId: before.id, depth: 0 }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'ticket.updated', 'ticket', before.id);
      return tx.supportTicket.findUniqueOrThrow({ where: { id: before.id } });
    });
  });

  app.post('/tickets/:id/notes', { preValidation: can('tickets.edit'), schema: { params: idParam, body: z.object({ body: z.string().trim().min(1).max(5000) }) } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const t = await db.supportTicket.findFirst({ where: { id: req.params.id, ...scope(ctx) } });
    if (!t) throw notFound('Ticket');
    const ev = await db.ticketEvent.create({ data: { ticketId: t.id, type: 'note', body: req.body.body, actorId: ctx.userId } });
    if (!t.firstResponseAt) await db.supportTicket.update({ where: { id: t.id }, data: { firstResponseAt: new Date() } });
    return reply.status(201).send(ev);
  });
}
