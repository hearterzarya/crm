import { z } from 'zod';
import { CALL_DISPOSITION, LEAD_STATUS, PIPELINE_STAGE, formatMoney, maskEmail, maskPhone } from '@everthere/shared';
import type { FastifyReply } from 'fastify';
import { type App, type Ctx, can, ctxOf, has } from '../http/context.js';
import { AppError, forbidden } from '../lib/errors.js';
import { type Table, toCsv, toPdf, toXlsx } from '../lib/tabular.js';
import { audit } from '../domain/audit.js';
import { acquisitionKpis, recognizedRevenue, revenueTotals, subscriptionMetrics, type Kpi, type Range } from '../domain/metrics.js';
import { getBusinessSettings } from '../domain/settings.js';
import { fullName, primaryOf } from '../domain/present.js';
import { leadFilters, leadWhere } from './leads.routes.js';
import { parseRange } from './dashboard.routes.js';
import type { Db } from '../db.js';

const REPORTS = {
  acquisition: { title: 'Acquisition KPIs', revenue: true },
  lead_sources: { title: 'Lead source performance', revenue: true },
  leads: { title: 'Lead report', revenue: false },
  sales_conversion: { title: 'Sales conversion', revenue: false },
  calling: { title: 'Calling performance', revenue: false },
  agents: { title: 'Agent performance', revenue: false },
  revenue: { title: 'Verified revenue', revenue: true },
  refunds: { title: 'Refunds and disputes', revenue: true },
  memberships: { title: 'Memberships', revenue: true },
  retention: { title: 'Customer retention', revenue: true },
  support: { title: 'Support performance', revenue: false },
  integration: { title: 'Integration health', revenue: false },
  data_quality: { title: 'Data quality', revenue: false },
} as const;
type ReportKey = keyof typeof REPORTS;

const query = z.object({
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  format: z.enum(['json', 'csv', 'xlsx', 'pdf']).default('json'),
  sourceId: z.uuid().optional(),
  campaignId: z.uuid().optional(),
});

const kpiValue = (k: Kpi) => (k.value == null ? 'Not available' : k.unit === 'money' ? formatMoney(k.value) : k.unit === 'ratio' ? `${(k.value * 100).toFixed(1)}%` : String(k.value));

async function buildReport(db: Db, ctx: Ctx, key: ReportKey, r: Range, tz: string, q: z.infer<typeof query>): Promise<Table & { kpis?: Kpi[] }> {
  const ws = ctx.workspaceId;
  const title = REPORTS[key].title;
  switch (key) {
    case 'acquisition': {
      const kpis = await acquisitionKpis(db, ws, r, tz, { sourceId: q.sourceId, campaignId: q.campaignId });
      return {
        title,
        kpis,
        columns: [{ key: 'label', label: 'Metric' }, { key: 'value', label: 'Value' }, { key: 'numerator', label: 'Numerator' }, { key: 'denominator', label: 'Denominator' }, { key: 'definition', label: 'Definition' }],
        rows: kpis.map((k) => ({ ...k, value: kpiValue(k), numerator: k.unit === 'money' && k.numerator != null ? formatMoney(k.numerator) : k.numerator ?? '—', denominator: k.denominator ?? '—', definition: k.note ? `${k.definition} (${k.note})` : k.definition })),
      };
    }
    case 'lead_sources': {
      const sources = await db.leadSource.findMany({ where: { workspaceId: ws }, orderBy: { name: 'asc' } });
      const rows = [];
      for (const s of [...sources, { id: null, name: 'Unattributed' }]) {
        const kpis = s.id ? await acquisitionKpis(db, ws, r, tz, { sourceId: s.id }) : null;
        const total = await db.lead.count({ where: { workspaceId: ws, sourceId: s.id, createdAt: { gte: r.from, lt: r.to } } });
        const k = Object.fromEntries((kpis ?? []).map((x) => [x.key, x]));
        rows.push({
          source: s.name,
          leads: total,
          eligible: k.eligible_inquiries?.value ?? '—',
          qualified: k.qualified_leads?.value ?? '—',
          cpl: k.cost_per_lead ? kpiValue(k.cost_per_lead) : '—',
          conversion: k.lead_to_sale ? kpiValue(k.lead_to_sale) : '—',
          customers: k.new_paying_customers?.value ?? '—',
          roas: k.roas ? kpiValue(k.roas) : '—',
        });
      }
      return { title, columns: [{ key: 'source', label: 'Source' }, { key: 'leads', label: 'All leads' }, { key: 'eligible', label: 'Eligible' }, { key: 'qualified', label: 'Qualified' }, { key: 'cpl', label: 'Cost per lead' }, { key: 'conversion', label: 'Lead-to-sale' }, { key: 'customers', label: 'New paying' }, { key: 'roas', label: 'ROAS' }], rows };
    }
    case 'leads': {
      const rows = await db.$queryRaw<{ day: string; status: string; n: bigint }[]>`
        SELECT to_char(("createdAt" AT TIME ZONE ${tz})::date, 'YYYY-MM-DD') AS day, status::text AS status, COUNT(*) AS n
        FROM leads WHERE "workspaceId" = ${ws}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1, 2 ORDER BY 1`;
      const days = [...new Set(rows.map((x) => x.day))];
      return {
        title,
        columns: [{ key: 'day', label: 'Day' }, { key: 'total', label: 'Total' }, ...LEAD_STATUS.values.map((s) => ({ key: s, label: LEAD_STATUS.labels[s] }))],
        rows: days.map((day) => {
          const of = rows.filter((x) => x.day === day);
          return { day, total: of.reduce((s, x) => s + Number(x.n), 0), ...Object.fromEntries(of.map((x) => [x.status, Number(x.n)])) };
        }),
      };
    }
    case 'sales_conversion': {
      const cohort = await db.opportunity.count({ where: { workspaceId: ws, createdAt: { gte: r.from, lt: r.to } } });
      const reached = await db.$queryRaw<{ stage: string; n: bigint }[]>`
        SELECT h."toStage" AS stage, COUNT(DISTINCT h."opportunityId") AS n FROM opportunity_stage_history h JOIN opportunities o ON o.id = h."opportunityId"
        WHERE o."workspaceId" = ${ws}::uuid AND o."createdAt" >= ${r.from} AND o."createdAt" < ${r.to} GROUP BY 1`;
      return {
        title,
        subtitle: `${cohort} opportunities created in the period`,
        columns: [{ key: 'stage', label: 'Stage' }, { key: 'reached', label: 'Reached' }, { key: 'rate', label: 'Of cohort' }],
        rows: PIPELINE_STAGE.values.map((s) => {
          const n = Number(reached.find((x) => x.stage === s)?.n ?? 0);
          return { stage: PIPELINE_STAGE.labels[s], reached: n, rate: cohort ? `${((n / cohort) * 100).toFixed(1)}%` : 'Not available' };
        }),
      };
    }
    case 'calling': {
      const rows = await db.$queryRaw<{ agent: string | null; disposition: string; n: bigint; dur: number | null }[]>`
        SELECT u.name AS agent, c.disposition, COUNT(*) AS n, AVG(c."durationSec")::float AS dur
        FROM call_activities c LEFT JOIN users u ON u.id = c."agentId"
        WHERE c."workspaceId" = ${ws}::uuid AND c."startedAt" >= ${r.from} AND c."startedAt" < ${r.to} GROUP BY 1, 2`;
      const agents = [...new Set(rows.map((x) => x.agent ?? 'GoHighLevel / unassigned'))];
      return {
        title,
        columns: [{ key: 'agent', label: 'Agent' }, { key: 'total', label: 'Calls' }, ...CALL_DISPOSITION.values.map((d) => ({ key: d, label: CALL_DISPOSITION.labels[d] }))],
        rows: agents.map((agent) => {
          const of = rows.filter((x) => (x.agent ?? 'GoHighLevel / unassigned') === agent);
          return { agent, total: of.reduce((s, x) => s + Number(x.n), 0), ...Object.fromEntries(of.map((x) => [x.disposition, Number(x.n)])) };
        }),
      };
    }
    case 'agents': {
      const rows = await db.$queryRaw<{ name: string; leads: bigint; contacted: bigint; calls: bigint; appts: bigint; won: bigint; lost: bigint }[]>`
        SELECT u.name,
          (SELECT COUNT(*) FROM leads l WHERE l."assignedToId" = u.id AND l."createdAt" >= ${r.from} AND l."createdAt" < ${r.to}) AS leads,
          (SELECT COUNT(DISTINCT c."customerId") FROM call_activities c WHERE c."agentId" = u.id AND c."startedAt" >= ${r.from} AND c."startedAt" < ${r.to}) AS contacted,
          (SELECT COUNT(*) FROM call_activities c WHERE c."agentId" = u.id AND c."startedAt" >= ${r.from} AND c."startedAt" < ${r.to}) AS calls,
          (SELECT COUNT(*) FROM appointments a WHERE a."agentId" = u.id AND a."createdAt" >= ${r.from} AND a."createdAt" < ${r.to} AND a.status <> 'cancelled') AS appts,
          (SELECT COUNT(*) FROM opportunities o WHERE o."assignedToId" = u.id AND o.status = 'won' AND o."closedAt" >= ${r.from} AND o."closedAt" < ${r.to}) AS won,
          (SELECT COUNT(*) FROM opportunities o WHERE o."assignedToId" = u.id AND o.status = 'lost' AND o."closedAt" >= ${r.from} AND o."closedAt" < ${r.to}) AS lost
        FROM users u WHERE u."workspaceId" = ${ws}::uuid AND u.status = 'active' ORDER BY u.name`;
      return {
        title,
        columns: [{ key: 'name', label: 'Agent' }, { key: 'leads', label: 'Leads assigned' }, { key: 'contacted', label: 'Customers called' }, { key: 'calls', label: 'Calls' }, { key: 'appts', label: 'Appointments' }, { key: 'won', label: 'Won' }, { key: 'lost', label: 'Lost' }, { key: 'winRate', label: 'Win rate' }],
        rows: rows.map((x) => {
          const won = Number(x.won);
          const closed = won + Number(x.lost);
          return { name: x.name, leads: Number(x.leads), contacted: Number(x.contacted), calls: Number(x.calls), appts: Number(x.appts), won, lost: Number(x.lost), winRate: closed ? `${((won / closed) * 100).toFixed(0)}%` : '—' };
        }),
      };
    }
    case 'revenue': {
      const [t, recognized, subs] = await Promise.all([revenueTotals(db, ws, r), recognizedRevenue(db, ws, r), subscriptionMetrics(db, ws)]);
      const rows = [
        { metric: 'Gross sales (verified, collected)', value: formatMoney(t.grossMinor), definition: 'Sum of verified payments collected in the period.' },
        { metric: 'Refunds', value: formatMoney(t.refundMinor), definition: 'Refunds issued in the period.' },
        { metric: 'Chargebacks', value: formatMoney(t.chargebackMinor), definition: 'Disputes lost or debited in the period.' },
        { metric: 'Net collected revenue', value: formatMoney(t.netMinor), definition: 'Gross sales − refunds − chargebacks.' },
        { metric: 'Recognized revenue', value: formatMoney(recognized), definition: 'One-time services when paid; plan payments spread over their term; less refunds and chargebacks.' },
        { metric: 'Monthly recurring revenue', value: formatMoney(subs.mrrMinor), definition: 'Active monthly memberships at current plan price. Annual plans are excluded.' },
        { metric: 'Annual contract value', value: formatMoney(subs.annualContractValueMinor), definition: 'Active annual memberships at current plan price.' },
        { metric: 'Active memberships', value: String(subs.activeMemberships), definition: 'Memberships with status Active.' },
      ];
      return { title, columns: [{ key: 'metric', label: 'Metric' }, { key: 'value', label: 'Value' }, { key: 'definition', label: 'Definition' }], rows };
    }
    case 'refunds': {
      const rows = await db.refund.findMany({ where: { workspaceId: ws, occurredAt: { gte: r.from, lt: r.to } }, orderBy: { occurredAt: 'desc' }, include: { payment: { select: { serviceName: true, externalTransactionId: true, processor: true } } } });
      return {
        title,
        columns: [{ key: 'occurredAt', label: 'Date' }, { key: 'kind', label: 'Type' }, { key: 'amount', label: 'Amount' }, { key: 'service', label: 'Service' }, { key: 'reference', label: 'Processor reference' }, { key: 'reason', label: 'Reason' }],
        rows: rows.map((x) => ({ occurredAt: x.occurredAt.toISOString().slice(0, 10), kind: x.kind, amount: formatMoney(x.amountMinor), service: x.payment.serviceName, reference: `${x.payment.processor} ${x.payment.externalTransactionId}`, reason: x.reason })),
      };
    }
    case 'memberships': {
      const rows = await db.$queryRaw<{ plan: string; interval: string; status: string; n: bigint }[]>`
        SELECT sp.name AS plan, sp."billingInterval" AS interval, m.status, COUNT(*) AS n FROM memberships m JOIN service_plans sp ON sp.id = m."planId"
        WHERE m."workspaceId" = ${ws}::uuid GROUP BY 1, 2, 3 ORDER BY 1`;
      const renewing = await db.membership.count({ where: { workspaceId: ws, status: 'active', renewsAt: { gte: r.from, lt: r.to } } });
      const cancelled = await db.membership.count({ where: { workspaceId: ws, cancelledAt: { gte: r.from, lt: r.to } } });
      return { title, subtitle: `${renewing} renewals due and ${cancelled} cancellations in the period`, columns: [{ key: 'plan', label: 'Plan' }, { key: 'interval', label: 'Billing' }, { key: 'status', label: 'Status' }, { key: 'n', label: 'Members' }], rows: rows.map((x) => ({ ...x, n: Number(x.n) })) };
    }
    case 'retention': {
      const [row] = await db.$queryRaw<{ payers: bigint; repeat: bigint; members: bigint; churned: bigint }[]>`
        SELECT
          (SELECT COUNT(DISTINCT "customerId") FROM payments WHERE "workspaceId" = ${ws}::uuid AND status IN ('paid','partially_refunded') AND "paidAt" < ${r.to}) AS payers,
          (SELECT COUNT(*) FROM (SELECT "customerId" FROM payments WHERE "workspaceId" = ${ws}::uuid AND status IN ('paid','partially_refunded') AND "paidAt" < ${r.to} GROUP BY 1 HAVING COUNT(*) > 1) x) AS repeat,
          (SELECT COUNT(*) FROM memberships WHERE "workspaceId" = ${ws}::uuid AND "startsAt" < ${r.from} AND ("cancelledAt" IS NULL OR "cancelledAt" >= ${r.from})) AS members,
          (SELECT COUNT(*) FROM memberships WHERE "workspaceId" = ${ws}::uuid AND "cancelledAt" >= ${r.from} AND "cancelledAt" < ${r.to}) AS churned`;
      const payers = Number(row?.payers ?? 0);
      const members = Number(row?.members ?? 0);
      return {
        title,
        columns: [{ key: 'metric', label: 'Metric' }, { key: 'value', label: 'Value' }, { key: 'definition', label: 'Definition' }],
        rows: [
          { metric: 'Paying customers to date', value: payers, definition: 'Customers with at least one collected payment before the end of the period.' },
          { metric: 'Repeat purchase rate', value: payers ? `${((Number(row!.repeat) / payers) * 100).toFixed(1)}%` : 'Not available', definition: 'Share of paying customers with more than one collected payment.' },
          { metric: 'Membership churn', value: members ? `${((Number(row!.churned) / members) * 100).toFixed(1)}%` : 'Not available', definition: 'Memberships cancelled in the period ÷ memberships active at the start of the period.' },
        ],
      };
    }
    case 'support': {
      const rows = await db.$queryRaw<{ category: string; opened: bigint; resolved: bigint; hours: number | null; csat: number | null; responses: bigint }[]>`
        SELECT category,
          COUNT(*) FILTER (WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to}) AS opened,
          COUNT(*) FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to}) AS resolved,
          AVG(EXTRACT(EPOCH FROM ("resolvedAt" - "createdAt")) / 3600) FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to})::float AS hours,
          AVG("satisfactionScore") FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to})::float AS csat,
          COUNT("satisfactionScore") FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to}) AS responses
        FROM support_tickets WHERE "workspaceId" = ${ws}::uuid GROUP BY category ORDER BY 2 DESC`;
      return {
        title,
        columns: [{ key: 'category', label: 'Category' }, { key: 'opened', label: 'Opened' }, { key: 'resolved', label: 'Resolved' }, { key: 'hours', label: 'Avg. hours to resolve' }, { key: 'csat', label: 'Avg. satisfaction (1–5)' }, { key: 'responses', label: 'Responses' }],
        rows: rows.map((x) => ({ category: x.category, opened: Number(x.opened), resolved: Number(x.resolved), hours: x.hours == null ? '—' : x.hours.toFixed(1), csat: x.csat == null ? '—' : x.csat.toFixed(2), responses: Number(x.responses) })),
      };
    }
    case 'integration': {
      const rows = await db.$queryRaw<{ topic: string; status: string; n: bigint }[]>`
        SELECT topic, status, COUNT(*) AS n FROM outbox_events WHERE ("workspaceId" = ${ws}::uuid OR "workspaceId" IS NULL) AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1, 2 ORDER BY 1`;
      const topics = [...new Set(rows.map((x) => x.topic))];
      const statuses = ['pending', 'processing', 'held', 'done', 'failed', 'dead'];
      return {
        title,
        columns: [{ key: 'topic', label: 'Job type' }, ...statuses.map((s) => ({ key: s, label: s[0]!.toUpperCase() + s.slice(1) }))],
        rows: topics.map((topic) => ({ topic, ...Object.fromEntries(statuses.map((s) => [s, Number(rows.find((x) => x.topic === topic && x.status === s)?.n ?? 0)])) })),
      };
    }
    case 'data_quality': {
      const [row] = await db.$queryRaw<Record<string, bigint>[]>`
        SELECT
          (SELECT COUNT(*) FROM customers c WHERE c."workspaceId" = ${ws}::uuid AND c."anonymizedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM customer_contact_methods m WHERE m."customerId" = c.id)) AS no_contact,
          (SELECT COUNT(*) FROM customers c WHERE c."workspaceId" = ${ws}::uuid AND c."anonymizedAt" IS NULL AND c.timezone IS NULL) AS no_timezone,
          (SELECT COUNT(*) FROM customers c WHERE c."workspaceId" = ${ws}::uuid AND c."anonymizedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM consent_records r WHERE r."customerId" = c.id AND r.status = 'granted')) AS no_consent,
          (SELECT COUNT(*) FROM leads l WHERE l."workspaceId" = ${ws}::uuid AND l."sourceId" IS NULL AND l."createdAt" >= ${r.from} AND l."createdAt" < ${r.to}) AS unattributed,
          (SELECT COUNT(*) FROM customer_contact_methods m WHERE m."workspaceId" = ${ws}::uuid AND m."verifiedAt" IS NULL) AS unverified_contacts,
          (SELECT COUNT(*) FROM sync_conflicts s WHERE s."workspaceId" = ${ws}::uuid AND s.status = 'open') AS open_conflicts,
          (SELECT COUNT(*) FROM leads l WHERE l."workspaceId" = ${ws}::uuid AND l.status = 'pending_verification') AS pending_verification`;
      const labels: Record<string, string> = {
        no_contact: 'Customers without any contact method',
        no_timezone: 'Customers without a time zone (calls blocked)',
        no_consent: 'Customers without any granted contact authorization',
        unattributed: 'Leads in the period without a source',
        unverified_contacts: 'Contact values not yet validated',
        open_conflicts: 'Unresolved duplicate / sync conflicts',
        pending_verification: 'Leads waiting for verification',
      };
      return { title, columns: [{ key: 'check', label: 'Check' }, { key: 'count', label: 'Records' }], rows: Object.entries(labels).map(([k, label]) => ({ check: label, count: Number(row?.[k] ?? 0) })) };
    }
  }
}

async function send(reply: FastifyReply, table: Table, format: 'csv' | 'xlsx' | 'pdf', filename: string) {
  const stamp = new Date().toISOString().slice(0, 10);
  const name = `${filename}-${stamp}.${format}`;
  reply.header('content-disposition', `attachment; filename="${name}"`);
  if (format === 'csv') return reply.type('text/csv; charset=utf-8').send(toCsv(table));
  if (format === 'xlsx') return reply.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(await toXlsx(table));
  return reply.type('application/pdf').send(await toPdf(table));
}

export async function reportRoutes(app: App) {
  const { db } = app.deps;

  app.get('/reports', { preValidation: can('reports.view') }, async (req) => {
    const ctx = ctxOf(req);
    return Object.entries(REPORTS)
      .filter(([, v]) => !v.revenue || has(ctx, 'revenue.view'))
      .map(([key, v]) => ({ key, title: v.title }));
  });

  app.get('/reports/:key', { preValidation: can('reports.view'), schema: { params: z.object({ key: z.enum(Object.keys(REPORTS) as [ReportKey, ...ReportKey[]]) }), querystring: query } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const key = req.params.key;
    if (REPORTS[key].revenue && !has(ctx, 'revenue.view')) throw forbidden('You do not have access to revenue reports');
    const r = parseRange(req.query);
    const { timezone } = await getBusinessSettings(db, ctx.workspaceId);
    const table = await buildReport(db, ctx, key, r, timezone, req.query);
    table.subtitle = [table.subtitle, `${r.from.toISOString().slice(0, 10)} to ${new Date(r.to.getTime() - 1).toISOString().slice(0, 10)} (${timezone})`].filter(Boolean).join(' · ');
    if (req.query.format === 'json') return table;
    if (!has(ctx, 'reports.export')) throw forbidden('You cannot export reports');
    await db.exportJob.create({ data: { workspaceId: ctx.workspaceId, kind: `report.${key}`, format: req.query.format, filters: req.query, rowCount: table.rows.length, containsPii: false, createdById: ctx.userId! } });
    await audit(db, ctx, 'report.exported', 'report', key, { format: { from: null, to: req.query.format } });
    return send(reply, table, req.query.format, key);
  });

  /** Customer-level export. Personal data is included only for roles that may see it; every export is logged. */
  app.get('/exports/leads', { preValidation: can('data.export'), schema: { querystring: z.record(z.string(), z.union([z.string(), z.array(z.string())])) } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const { format = 'csv', ...filters } = req.query as Record<string, string>;
    if (!['csv', 'xlsx'].includes(format)) throw new AppError('bad_request', 'Choose csv or xlsx');
    const q = leadFilters.parse({ ...filters, page: 1, pageSize: 100 });
    const pii = has(ctx, 'customers.view_pii');
    const leads = await db.lead.findMany({
      where: leadWhere(ctx.workspaceId, ctx.userId!, has(ctx, 'leads.view_all'), q),
      orderBy: { createdAt: 'desc' },
      take: 50_000,
      include: { customer: { include: { contactMethods: true } }, source: { select: { name: true } }, assignedTo: { select: { name: true } } },
    });
    const table: Table = {
      title: 'Leads',
      columns: [
        { key: 'created', label: 'Created (UTC)' }, { key: 'name', label: 'Name' }, { key: 'phone', label: 'Phone' }, { key: 'email', label: 'Email' }, { key: 'state', label: 'State' },
        { key: 'status', label: 'Status' }, { key: 'service', label: 'Requested service' }, { key: 'score', label: 'Score' }, { key: 'source', label: 'Source' }, { key: 'agent', label: 'Assigned to' }, { key: 'dnc', label: 'Do not contact' },
      ],
      rows: leads.map((l) => {
        const phone = primaryOf(l.customer.contactMethods, 'phone')?.value;
        const email = primaryOf(l.customer.contactMethods, 'email')?.value;
        return {
          created: l.createdAt.toISOString(), name: fullName(l.customer),
          phone: phone ? (pii ? phone : maskPhone(phone)) : '', email: email ? (pii ? email : maskEmail(email)) : '',
          state: l.customer.state ?? '', status: LEAD_STATUS.labels[l.status], service: l.requestedService, score: l.score ?? '', source: l.source?.name ?? '', agent: l.assignedTo?.name ?? '', dnc: l.customer.doNotContact ? 'Yes' : 'No',
        };
      }),
    };
    await db.exportJob.create({ data: { workspaceId: ctx.workspaceId, kind: 'leads', format, filters, rowCount: table.rows.length, containsPii: pii, createdById: ctx.userId! } });
    await audit(db, ctx, 'data.exported', 'lead', null, { rows: { from: null, to: table.rows.length }, containsPii: { from: null, to: pii } });
    return send(reply, table, format as 'csv' | 'xlsx', 'leads');
  });
}
