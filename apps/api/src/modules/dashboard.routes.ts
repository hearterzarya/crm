import { dateRangeQuery } from '@everthere/shared';
import { type App, can, ctxOf, has } from '../http/context.js';
import { AppError } from '../lib/errors.js';
import { acquisitionKpis, dailySeries, revenueTotals, subscriptionMetrics, type Range } from '../domain/metrics.js';
import { getBusinessSettings } from '../domain/settings.js';
import { fullName } from '../domain/present.js';

export function parseRange(q: { from: string; to: string }): Range {
  const r = { from: new Date(q.from), to: new Date(q.to) };
  if (r.to <= r.from) throw new AppError('validation_failed', 'The end of the range must be after the start');
  if (r.to.getTime() - r.from.getTime() > 366 * 864e5 * 2) throw new AppError('validation_failed', 'Choose a range of two years or less');
  return r;
}

export async function dashboardRoutes(app: App) {
  const { db } = app.deps;

  app.get('/dashboard', { preValidation: can('dashboard.view'), schema: { querystring: dateRangeQuery } }, async (req) => {
    const ctx = ctxOf(req);
    const ws = ctx.workspaceId;
    const r = parseRange(req.query);
    const settings = await getBusinessSettings(db, ws);
    const tz = settings.timezone;
    const showRevenue = has(ctx, 'revenue.view');
    const now = new Date();

    const [
      totalCustomers,
      pendingCallbacks,
      callsCompleted,
      appointmentsBooked,
      payingCustomers,
      kpis,
      inquiryTrend,
      sources,
      pipeline,
      dispositions,
      upcoming,
      myTasks,
      recent,
      integration,
      syncPending,
      syncFailed,
      paymentStatus,
      csat,
      onlineAgents,
      agentRows,
    ] = await Promise.all([
      db.customer.count({ where: { workspaceId: ws, anonymizedAt: null } }),
      db.task.count({ where: { workspaceId: ws, type: 'callback', status: { in: ['open', 'in_progress'] } } }),
      db.callActivity.count({ where: { workspaceId: ws, startedAt: { gte: r.from, lt: r.to } } }),
      db.appointment.count({ where: { workspaceId: ws, createdAt: { gte: r.from, lt: r.to }, status: { not: 'cancelled' } } }),
      db.payment.findMany({ where: { workspaceId: ws, status: { in: ['paid', 'partially_refunded'] } }, distinct: ['customerId'], select: { customerId: true } }).then((x) => x.length),
      acquisitionKpis(db, ws, r, tz),
      dailySeries(db, ws, r, tz, 'leads'),
      db.$queryRaw<{ name: string | null; n: bigint }[]>`
        SELECT s.name, COUNT(*) AS n FROM leads l LEFT JOIN lead_sources s ON s.id = l."sourceId"
        WHERE l."workspaceId" = ${ws}::uuid AND l."createdAt" >= ${r.from} AND l."createdAt" < ${r.to} GROUP BY s.name ORDER BY n DESC`,
      db.opportunity.groupBy({ by: ['stageKey'], where: { workspaceId: ws, status: 'open' }, _count: { _all: true }, _sum: { valueMinor: true } }),
      db.callActivity.groupBy({ by: ['disposition'], where: { workspaceId: ws, startedAt: { gte: r.from, lt: r.to } }, _count: { _all: true } }),
      db.appointment.findMany({
        where: { workspaceId: ws, startsAt: { gte: now }, status: { in: ['scheduled', 'confirmed'] } },
        orderBy: { startsAt: 'asc' },
        take: 6,
        include: { customer: { select: { firstName: true, lastName: true } } },
      }),
      db.task.findMany({
        where: { workspaceId: ws, assigneeId: ctx.userId, status: { in: ['open', 'in_progress'] } },
        orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }],
        take: 6,
      }),
      db.auditLog.findMany({ where: { workspaceId: ws, action: { notIn: ['auth.login', 'auth.login_failed', 'call.check_passed', 'call.check_blocked'] } }, orderBy: { createdAt: 'desc' }, take: 12 }),
      db.integrationConnection.findUnique({ where: { workspaceId_provider: { workspaceId: ws, provider: 'ghl' } }, select: { status: true, lastSuccessAt: true, lastSyncAt: true, locationName: true } }),
      db.outboxEvent.count({ where: { workspaceId: ws, topic: { startsWith: 'ghl.' }, status: { in: ['pending', 'processing', 'held'] } } }),
      db.outboxEvent.count({ where: { workspaceId: ws, status: { in: ['failed', 'dead'] } } }),
      showRevenue ? db.payment.groupBy({ by: ['status'], where: { workspaceId: ws, createdAt: { gte: r.from, lt: r.to } }, _count: { _all: true }, _sum: { amountMinor: true } }) : Promise.resolve(null),
      db.supportTicket.aggregate({ where: { workspaceId: ws, resolvedAt: { gte: r.from, lt: r.to }, satisfactionScore: { not: null } }, _avg: { satisfactionScore: true }, _count: { satisfactionScore: true } }),
      db.session.findMany({ where: { revokedAt: null, lastSeenAt: { gte: new Date(now.getTime() - 15 * 60_000) }, user: { workspaceId: ws } }, distinct: ['userId'], select: { userId: true } }).then((x) => x.length),
      db.$queryRaw<{ id: string; name: string; leads: bigint; calls: bigint; appts: bigint; won: bigint; revenue: bigint | null }[]>`
        SELECT u.id, u.name,
          (SELECT COUNT(*) FROM leads l WHERE l."assignedToId" = u.id AND l."createdAt" >= ${r.from} AND l."createdAt" < ${r.to}) AS leads,
          (SELECT COUNT(*) FROM call_activities c WHERE c."agentId" = u.id AND c."startedAt" >= ${r.from} AND c."startedAt" < ${r.to}) AS calls,
          (SELECT COUNT(*) FROM appointments a WHERE a."agentId" = u.id AND a."createdAt" >= ${r.from} AND a."createdAt" < ${r.to} AND a.status <> 'cancelled') AS appts,
          (SELECT COUNT(*) FROM opportunities o WHERE o."assignedToId" = u.id AND o.status = 'won' AND o."closedAt" >= ${r.from} AND o."closedAt" < ${r.to}) AS won,
          (SELECT SUM(p."amountMinor") FROM payments p JOIN opportunities o ON o.id = p."opportunityId"
             WHERE o."assignedToId" = u.id AND p.status IN ('paid','partially_refunded') AND p."paidAt" >= ${r.from} AND p."paidAt" < ${r.to}) AS revenue
        FROM users u WHERE u."workspaceId" = ${ws}::uuid AND u.status = 'active'
          AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles ro ON ro.id = ur."roleId" WHERE ur."userId" = u.id AND ro.key IN ('sales_agent', 'sales_manager'))
        ORDER BY u.name`,
    ]);

    const revenue = showRevenue ? await revenueTotals(db, ws, r) : null;
    const subs = await subscriptionMetrics(db, ws);
    const revenueTrend = showRevenue ? await dailySeries(db, ws, r, tz, 'revenue') : null;
    const actorIds = [...new Set(recent.map((a) => a.actorId).filter(Boolean) as string[])];
    const actors = await db.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } });
    const byKey = Object.fromEntries(kpis.map((k) => [k.key, k]));

    return {
      range: { from: r.from, to: r.to, timezone: tz },
      metrics: {
        totalCustomers,
        newInquiries: byKey.eligible_inquiries,
        qualifiedLeads: byKey.qualified_leads,
        pendingCallbacks,
        callsCompleted,
        appointmentsBooked,
        payingCustomers,
        verifiedRevenue: revenue ? { netMinor: revenue.netMinor, grossMinor: revenue.grossMinor } : null,
        activeMemberships: subs.activeMemberships,
        refunds: revenue ? { refundMinor: revenue.refundMinor, chargebackMinor: revenue.chargebackMinor } : null,
        conversion: byKey.lead_to_sale,
        cac: showRevenue ? byKey.cac : null,
        pendingSync: syncPending,
        failedJobs: syncFailed,
        onlineAgents,
      },
      charts: {
        revenueTrend,
        inquiryTrend,
        sources: sources.map((s) => ({ name: s.name ?? 'Unattributed', value: Number(s.n) })),
        pipeline: pipeline.map((p) => ({ stage: p.stageKey, count: p._count._all, valueMinor: p._sum.valueMinor ?? 0 })),
        dispositions: dispositions.map((d) => ({ disposition: d.disposition, count: d._count._all })),
      },
      agents: agentRows.map((a) => ({ id: a.id, name: a.name, leads: Number(a.leads), calls: Number(a.calls), appointments: Number(a.appts), won: Number(a.won), revenueMinor: showRevenue ? Number(a.revenue ?? 0) : null })),
      upcomingAppointments: upcoming.map((a) => ({ id: a.id, title: a.title, startsAt: a.startsAt, timezone: a.timezone, customerName: fullName(a.customer), customerId: a.customerId })),
      myTasks,
      recentActivity: recent.map((a) => ({ id: a.id, action: a.action, entityType: a.entityType, entityId: a.entityId, at: a.createdAt, actor: actors.find((x) => x.id === a.actorId)?.name ?? (a.actorType === 'integration' ? 'GoHighLevel' : 'System') })),
      integration: { ...(integration ?? { status: 'not_configured', lastSuccessAt: null, lastSyncAt: null, locationName: null }), pendingJobs: syncPending, failedJobs: syncFailed },
      payments: paymentStatus?.map((p) => ({ status: p.status, count: p._count._all, amountMinor: p._sum.amountMinor ?? 0 })) ?? null,
      satisfaction: { average: csat._avg.satisfactionScore, responses: csat._count.satisfactionScore },
    };
  });
}
