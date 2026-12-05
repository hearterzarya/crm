import { z } from 'zod';
import { ALL_PERMISSIONS, PERMISSIONS, businessSettingsInput, listQuery, scoringRulesInput, userInput, userUpdateInput, type Permission } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, can, ctxOf, has } from '../http/context.js';
import { AppError, forbidden, notFound } from '../lib/errors.js';
import { hashPassword } from '../lib/crypto.js';
import { pageArgs } from '../lib/pagination.js';
import { audit, changes } from '../domain/audit.js';
import { enqueue } from '../domain/outbox.js';
import { activeRuleSet } from '../domain/scoring.js';
import { getBusinessSettings } from '../domain/settings.js';
import { fullName } from '../domain/present.js';

const idParam = z.object({ id: z.uuid() });

export async function adminRoutes(app: App) {
  const { db } = app.deps;

  // ───────── Users & roles ─────────
  app.get('/users', { preValidation: can('users.manage') }, async (req) => {
    const ctx = ctxOf(req);
    const users = await db.user.findMany({
      where: { workspaceId: ctx.workspaceId },
      orderBy: { name: 'asc' },
      select: { id: true, email: true, name: true, status: true, mfaEnabledAt: true, lastLoginAt: true, lockedUntil: true, createdAt: true, roles: { select: { role: { select: { key: true, name: true } } } } },
    });
    return users.map(({ roles, mfaEnabledAt, ...u }) => ({ ...u, mfaEnabled: !!mfaEnabledAt, roles: roles.map((r) => r.role) }));
  });

  const resolveRoles = async (workspaceId: string, keys: string[], actorIsOwner: boolean) => {
    const roles = await db.role.findMany({ where: { workspaceId, key: { in: keys } } });
    if (roles.length !== new Set(keys).size) throw new AppError('validation_failed', 'Unknown role');
    if (roles.some((r) => r.key === 'owner') && !actorIsOwner) throw forbidden('Only an owner can grant the owner role');
    return roles;
  };

  app.post('/users', { preValidation: can('users.manage'), schema: { body: userInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const roles = await resolveRoles(ctx.workspaceId, req.body.roleKeys, req.auth!.roles.includes('owner'));
    const user = await db.$transaction(async (tx) => {
      const u = await tx.user.create({ data: { workspaceId: ctx.workspaceId, email: req.body.email.toLowerCase(), name: req.body.name, passwordHash: await hashPassword(req.body.password) } });
      await tx.userRole.createMany({ data: roles.map((r) => ({ userId: u.id, roleId: r.id })) });
      await audit(tx, ctx, 'user.created', 'user', u.id, { roles: { from: null, to: req.body.roleKeys } });
      return u;
    });
    return reply.status(201).send({ id: user.id });
  });

  app.patch('/users/:id', { preValidation: can('users.manage'), schema: { params: idParam, body: userUpdateInput } }, async (req) => {
    const ctx = ctxOf(req);
    const target = await db.user.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { roles: { include: { role: true } } } });
    if (!target) throw notFound('User');
    const actorIsOwner = req.auth!.roles.includes('owner');
    const targetIsOwner = target.roles.some((r) => r.role.key === 'owner');
    if (targetIsOwner && !actorIsOwner) throw forbidden('Only an owner can change another owner');
    const losingOwner = targetIsOwner && ((req.body.roleKeys && !req.body.roleKeys.includes('owner')) || req.body.status === 'disabled');
    if (losingOwner) {
      const owners = await db.userRole.count({ where: { role: { workspaceId: ctx.workspaceId, key: 'owner' }, user: { status: 'active' } } });
      if (owners <= 1) throw new AppError('bad_request', 'The workspace must keep at least one active owner');
    }
    if (target.id === ctx.userId && req.body.status === 'disabled') throw new AppError('bad_request', 'You cannot disable your own account');
    await db.$transaction(async (tx) => {
      if (req.body.roleKeys) {
        const roles = await resolveRoles(ctx.workspaceId, req.body.roleKeys, actorIsOwner);
        await tx.userRole.deleteMany({ where: { userId: target.id } });
        await tx.userRole.createMany({ data: roles.map((r) => ({ userId: target.id, roleId: r.id })) });
      }
      await tx.user.update({ where: { id: target.id }, data: { name: req.body.name, status: req.body.status } });
      if (req.body.status === 'disabled' || req.body.roleKeys) {
        await tx.session.updateMany({ where: { userId: target.id, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      await audit(tx, ctx, 'user.updated', 'user', target.id, changes({ roles: target.roles.map((r) => r.role.key), status: target.status, name: target.name }, { roles: req.body.roleKeys, status: req.body.status, name: req.body.name }));
    });
    return { ok: true };
  });

  app.post('/users/:id/reset-mfa', { preValidation: can('users.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const res = await db.user.updateMany({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, data: { mfaEnabledAt: null, mfaSecretEnc: null } });
    if (!res.count) throw notFound('User');
    await db.session.updateMany({ where: { userId: req.params.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await audit(db, ctx, 'user.mfa_reset', 'user', req.params.id);
    return { ok: true };
  });

  app.post('/users/:id/unlock', { preValidation: can('users.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    await db.user.updateMany({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, data: { failedLogins: 0, lockedUntil: null } });
    await audit(db, ctx, 'user.unlocked', 'user', req.params.id);
    return { ok: true };
  });

  app.get('/roles', { preValidation: can('users.manage') }, async (req) => {
    const ctx = ctxOf(req);
    const roles = await db.role.findMany({ where: { workspaceId: ctx.workspaceId }, include: { permissions: true, _count: { select: { users: true } } }, orderBy: { name: 'asc' } });
    return { roles: roles.map((r) => ({ id: r.id, key: r.key, name: r.name, privileged: r.privileged, isSystem: r.isSystem, users: r._count.users, permissions: r.permissions.map((p) => p.permissionKey) })), catalog: PERMISSIONS };
  });

  app.put('/roles/:id/permissions', { preValidation: can('users.manage'), schema: { params: idParam, body: z.object({ permissions: z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])) }) } }, async (req) => {
    const ctx = ctxOf(req);
    const role = await db.role.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { permissions: true } });
    if (!role) throw notFound('Role');
    if (role.key === 'owner') throw new AppError('bad_request', 'Owner permissions cannot be reduced');
    if (!req.auth!.roles.includes('owner') && (req.body.permissions as Permission[]).some((p) => !has(ctx, p))) throw forbidden('You cannot grant permissions you do not hold');
    await db.$transaction([
      db.rolePermission.deleteMany({ where: { roleId: role.id } }),
      db.rolePermission.createMany({ data: req.body.permissions.map((permissionKey) => ({ roleId: role.id, permissionKey })) }),
    ]);
    await audit(db, ctx, 'role.permissions_updated', 'role', role.id, { permissions: { from: role.permissions.map((p) => p.permissionKey), to: req.body.permissions } });
    return { ok: true };
  });

  // ───────── Settings ─────────
  app.get('/settings/business', { preValidation: can('dashboard.view') }, async (req) => getBusinessSettings(db, ctxOf(req).workspaceId));

  app.put('/settings/business', { preValidation: can('settings.manage'), schema: { body: businessSettingsInput } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await getBusinessSettings(db, ctx.workspaceId);
    if (req.body.callingHours.start >= req.body.callingHours.end) throw new AppError('validation_failed', 'Calling hours must end after they start');
    await db.systemSetting.upsert({
      where: { workspaceId_key: { workspaceId: ctx.workspaceId, key: 'business' } },
      create: { workspaceId: ctx.workspaceId, key: 'business', value: req.body, updatedById: ctx.userId },
      update: { value: req.body, updatedById: ctx.userId },
    });
    await audit(db, ctx, before.automationPaused !== req.body.automationPaused ? (req.body.automationPaused ? 'automation.paused' : 'automation.resumed') : 'settings.updated', 'settings', 'business', changes(before, req.body));
    return { ok: true };
  });

  app.get('/settings/scoring', { preValidation: can('leads.view_all', 'settings.manage') }, async (req) => {
    const ctx = ctxOf(req);
    const active = await activeRuleSet(db, ctx.workspaceId);
    const history = await db.scoringRuleSet.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { version: 'desc' }, take: 20 });
    return { active, history };
  });

  /** New rules become a new version. Existing scores keep their version until an explicit recalculation records the change. */
  app.put('/settings/scoring', { preValidation: can('settings.manage'), schema: { body: scoringRulesInput.extend({ recalculate: z.boolean().default(false) }) } }, async (req) => {
    const ctx = ctxOf(req);
    const { recalculate, ...rules } = req.body;
    if (!(rules.bands.high > rules.bands.medium && rules.bands.medium > rules.bands.low)) throw new AppError('validation_failed', 'Bands must be High > Medium > Further qualification');
    const total = Object.values(rules.rules).reduce((s, n) => s + n, 0);
    if (total > 100) throw new AppError('validation_failed', `Points add up to ${total}; the maximum is 100`);
    const version = await db.$transaction(async (tx) => {
      const last = await tx.scoringRuleSet.findFirst({ where: { workspaceId: ctx.workspaceId }, orderBy: { version: 'desc' } });
      const v = (last?.version ?? 0) + 1;
      await tx.scoringRuleSet.updateMany({ where: { workspaceId: ctx.workspaceId, isActive: true }, data: { isActive: false } });
      await tx.scoringRuleSet.create({ data: { workspaceId: ctx.workspaceId, version: v, rules: rules as Prisma.InputJsonObject, isActive: true, createdById: ctx.userId } });
      if (recalculate) await enqueue(tx, 'scoring.recalculate', { afterId: null, ruleVersion: v }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'scoring.rules_changed', 'scoring', String(v), { version: { from: last?.version ?? 0, to: v } });
      return v;
    });
    return { version };
  });

  // ───────── Audit log ─────────
  app.get(
    '/audit-logs',
    { preValidation: can('audit.view'), schema: { querystring: listQuery.extend({ entityType: z.string().max(40).optional(), entityId: z.string().max(60).optional(), actorId: z.uuid().optional(), action: z.string().max(60).optional(), from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() }) } },
    async (req) => {
      const ctx = ctxOf(req);
      const q = req.query;
      const where: Prisma.AuditLogWhereInput = { workspaceId: ctx.workspaceId };
      if (q.entityType) where.entityType = q.entityType;
      if (q.entityId) where.entityId = q.entityId;
      if (q.actorId) where.actorId = q.actorId;
      if (q.action) where.action = { startsWith: q.action };
      if (q.from || q.to) where.createdAt = { gte: q.from ? new Date(q.from) : undefined, lt: q.to ? new Date(q.to) : undefined };
      const [items, total] = await Promise.all([db.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(q) }), db.auditLog.count({ where })]);
      const actors = await db.user.findMany({ where: { id: { in: [...new Set(items.map((i) => i.actorId).filter(Boolean) as string[])] } }, select: { id: true, name: true } });
      return { items: items.map((i) => ({ ...i, actor: actors.find((a) => a.id === i.actorId)?.name ?? (i.actorType === 'integration' ? 'GoHighLevel' : 'System') })), total, page: q.page, pageSize: q.pageSize };
    },
  );

  // ───────── Notifications ─────────
  app.get('/notifications', async (req) => {
    const ctx = ctxOf(req);
    const [items, unread] = await Promise.all([
      db.notification.findMany({ where: { userId: ctx.userId! }, orderBy: { createdAt: 'desc' }, take: 50 }),
      db.notification.count({ where: { userId: ctx.userId!, readAt: null } }),
    ]);
    return { items, unread };
  });
  app.post('/notifications/:id/read', { schema: { params: idParam } }, async (req) => {
    await db.notification.updateMany({ where: { id: req.params.id, userId: ctxOf(req).userId! }, data: { readAt: new Date() } });
    return { ok: true };
  });
  app.post('/notifications/read-all', async (req) => {
    await db.notification.updateMany({ where: { userId: ctxOf(req).userId!, readAt: null }, data: { readAt: new Date() } });
    return { ok: true };
  });

  // ───────── Global search ─────────
  app.get('/search', { schema: { querystring: z.object({ q: z.string().trim().min(2).max(80) }) } }, async (req) => {
    const ctx = ctxOf(req);
    const q = req.query.q;
    const digits = q.replace(/\D/g, '');
    const ticketNo = /^#?(\d{3,7})$/.exec(q)?.[1];
    const canCustomers = has(ctx, 'customers.view') && (has(ctx, 'leads.view_all') || has(ctx, 'tickets.edit'));
    const [customers, tickets] = await Promise.all([
      canCustomers
        ? db.customer.findMany({
            where: {
              workspaceId: ctx.workspaceId,
              anonymizedAt: null,
              OR: [
                { firstName: { contains: q, mode: 'insensitive' } },
                { lastName: { contains: q, mode: 'insensitive' } },
                ...(digits.length >= 4 ? [{ contactMethods: { some: { value: { contains: digits } } } }] : []),
                ...(q.includes('@') ? [{ contactMethods: { some: { value: { contains: q.toLowerCase() } } } }] : []),
              ],
            },
            take: 8,
            select: { id: true, firstName: true, lastName: true, state: true },
          })
        : [],
      has(ctx, 'tickets.view')
        ? db.supportTicket.findMany({ where: { workspaceId: ctx.workspaceId, OR: [{ issueSummary: { contains: q, mode: 'insensitive' } }, ...(ticketNo ? [{ number: Number(ticketNo) }] : [])] }, take: 5, select: { id: true, number: true, issueSummary: true } })
        : [],
    ]);
    return { customers: customers.map((c) => ({ id: c.id, name: fullName(c), state: c.state })), tickets };
  });

  // ───────── Saved views ─────────
  app.get('/views', { schema: { querystring: z.object({ page: z.string().max(40) }) } }, async (req) => {
    return db.savedView.findMany({ where: { userId: ctxOf(req).userId!, page: req.query.page }, orderBy: { name: 'asc' } });
  });
  app.post('/views', { schema: { body: z.object({ page: z.string().max(40), name: z.string().trim().min(1).max(60), state: z.record(z.string(), z.unknown()) }) } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const v = await db.savedView.upsert({
      where: { userId_page_name: { userId: ctx.userId!, page: req.body.page, name: req.body.name } },
      create: { workspaceId: ctx.workspaceId, userId: ctx.userId!, page: req.body.page, name: req.body.name, state: req.body.state as Prisma.InputJsonObject },
      update: { state: req.body.state as Prisma.InputJsonObject },
    });
    return reply.status(201).send(v);
  });
  app.delete('/views/:id', { schema: { params: idParam } }, async (req) => {
    await db.savedView.deleteMany({ where: { id: req.params.id, userId: ctxOf(req).userId! } });
    return { ok: true };
  });

  // ───────── System health (authenticated detail) ─────────
  app.get('/health/details', { preValidation: can('integrations.view', 'settings.manage') }, async (req) => {
    const ctx = ctxOf(req);
    const t0 = performance.now();
    await db.$queryRaw`SELECT 1`;
    const dbMs = Math.round(performance.now() - t0);
    const [workers, queue, oldestPending, webhookFailures, conn] = await Promise.all([
      db.workerHeartbeat.findMany({ orderBy: { lastBeatAt: 'desc' }, take: 5 }),
      db.outboxEvent.groupBy({ by: ['status'], where: { OR: [{ workspaceId: ctx.workspaceId }, { workspaceId: null }] }, _count: { _all: true } }),
      db.outboxEvent.findFirst({ where: { status: 'pending', availableAt: { lte: new Date() } }, orderBy: { availableAt: 'asc' }, select: { availableAt: true } }),
      db.webhookEvent.count({ where: { workspaceId: ctx.workspaceId, status: 'failed' } }),
      db.integrationConnection.findUnique({ where: { workspaceId_provider: { workspaceId: ctx.workspaceId, provider: 'ghl' } }, select: { status: true, lastSuccessAt: true, lastSyncAt: true } }),
    ]);
    const lastBackup = await db.systemSetting.findUnique({ where: { workspaceId_key: { workspaceId: ctx.workspaceId, key: 'last_backup' } } });
    return {
      api: { status: 'ok', uptimeSec: Math.round(process.uptime()), version: process.env.APP_VERSION ?? 'dev' },
      database: { status: 'ok', latencyMs: dbMs },
      workers: workers.map((w) => ({ id: w.id, lastBeatAt: w.lastBeatAt, healthy: Date.now() - w.lastBeatAt.getTime() < 90_000, info: w.info })),
      queue: { ...Object.fromEntries(queue.map((q) => [q.status, q._count._all])), oldestPendingSec: oldestPending ? Math.round((Date.now() - oldestPending.availableAt.getTime()) / 1000) : 0 },
      webhookFailures,
      ghl: conn ?? { status: 'not_configured' },
      lastBackup: lastBackup?.value ?? null,
    };
  });
}

export async function publicHealthRoutes(app: App) {
  app.get('/health', async (_req, reply) => {
    try {
      await app.deps.db.$queryRaw`SELECT 1`;
      return { status: 'ok' };
    } catch {
      return reply.status(503).send({ status: 'degraded', database: 'unreachable' });
    }
  });
}
