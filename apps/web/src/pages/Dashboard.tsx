import { CALL_DISPOSITION, PIPELINE_STAGE } from '@everthere/shared';
import { Link } from 'react-router';
import { BarList, Metric, MetricGrid, TrendChart } from '../components/charts';
import { DateRangePicker, useDateRange } from '../components/DateRange';
import { Async, Badge, EmptyState, PageHeader, Panel, StatusBadge, type Tone } from '../components/ui';
import { qs, useApiQuery } from '../lib/api';
import { fmtDateTime, fmtNumber, fmtPercent, fmtRelative, formatMoney, humanize } from '../lib/format';
import { useMe } from '../lib/session';

type Kpi = { key: string; label: string; unit: 'money' | 'ratio' | 'count'; value: number | null; numerator: number | null; denominator: number | null; definition: string; note?: string };
type Dashboard = {
  range: { from: string; to: string; timezone: string };
  metrics: {
    totalCustomers: number;
    newInquiries: Kpi;
    qualifiedLeads: Kpi;
    pendingCallbacks: number;
    callsCompleted: number;
    appointmentsBooked: number;
    payingCustomers: number;
    verifiedRevenue: { netMinor: number; grossMinor: number } | null;
    activeMemberships: number;
    refunds: { refundMinor: number; chargebackMinor: number } | null;
    conversion: Kpi;
    cac: Kpi | null;
    pendingSync: number;
    failedJobs: number;
    onlineAgents: number;
  };
  charts: {
    revenueTrend: { day: string; value: number }[] | null;
    inquiryTrend: { day: string; value: number }[];
    sources: { name: string; value: number }[];
    pipeline: { stage: string; count: number; valueMinor: number }[];
    dispositions: { disposition: string; count: number }[];
  };
  agents: { id: string; name: string; leads: number; calls: number; appointments: number; won: number; revenueMinor: number | null }[];
  upcomingAppointments: { id: string; title: string; startsAt: string; timezone: string; customerName: string; customerId: string }[];
  myTasks: { id: string; title: string; dueAt: string | null; priority: string }[];
  recentActivity: { id: string; action: string; entityType: string; entityId: string | null; at: string; actor: string }[];
  integration: { status: string; lastSuccessAt: string | null; lastSyncAt?: string | null; locationName: string | null; pendingJobs: number; failedJobs: number };
  payments: { status: string; count: number; amountMinor: number }[] | null;
  satisfaction: { average: number | null; responses: number };
};

const kpiValue = (k: Kpi | null | undefined) => (!k || k.value == null ? 'Not available' : k.unit === 'money' ? formatMoney(k.value) : k.unit === 'ratio' ? fmtPercent(k.value) : fmtNumber(k.value));
const INTEGRATION_TONE: Record<string, Tone> = { connected: 'success', permission_missing: 'warning', invalid_credentials: 'error', error: 'error', not_configured: 'neutral' };

export function DashboardPage() {
  const me = useMe();
  const range = useDateRange('30d');
  const q = useApiQuery<Dashboard>(`/dashboard${qs({ from: range.from, to: range.to })}`, { refetchInterval: 120_000 });
  const tz = me.workspace.timezone;

  return (
    <>
      <PageHeader title="Overview" description="Figures for the selected period; revenue counts verified payments only." actions={<DateRangePicker range={range} />} />
      <Async q={q} rows={10}>
        {(d) => {
          const m = d.metrics;
          return (
            <div className="flex flex-col gap-4">
              <MetricGrid className="grid-cols-2 md:grid-cols-4 xl:grid-cols-7">
                <Metric label="Customer records" value={fmtNumber(m.totalCustomers)} hint="All time" />
                <Metric label="New inquiries" value={kpiValue(m.newInquiries)} hint={m.newInquiries.definition} />
                <Metric label="Qualified leads" value={kpiValue(m.qualifiedLeads)} />
                <Metric label="Pending callbacks" value={fmtNumber(m.pendingCallbacks)} tone={m.pendingCallbacks > 20 ? 'warning' : undefined} hint="Open now" />
                <Metric label="Calls completed" value={fmtNumber(m.callsCompleted)} />
                <Metric label="Appointments booked" value={fmtNumber(m.appointmentsBooked)} />
                <Metric label="Paying customers" value={fmtNumber(m.payingCustomers)} />
                <Metric label="Verified revenue (net)" value={m.verifiedRevenue ? formatMoney(m.verifiedRevenue.netMinor) : 'Not available'} hint={m.verifiedRevenue ? `Gross ${formatMoney(m.verifiedRevenue.grossMinor)}` : undefined} />
                <Metric label="Refunds & chargebacks" value={m.refunds ? formatMoney(m.refunds.refundMinor + m.refunds.chargebackMinor) : 'Not available'} hint={m.refunds ? `Chargebacks ${formatMoney(m.refunds.chargebackMinor)}` : undefined} />
                <Metric label="Active memberships" value={fmtNumber(m.activeMemberships)} hint="Now" />
                <Metric label="Lead-to-sale conversion" value={kpiValue(m.conversion)} hint={m.conversion.numerator != null ? `${m.conversion.numerator} of ${m.conversion.denominator}` : m.conversion.note} />
                <Metric label="Avg. acquisition cost" value={kpiValue(m.cac)} hint={m.cac?.note ?? m.cac?.definition} />
                <Metric label="Pending sync jobs" value={fmtNumber(m.pendingSync)} tone={m.failedJobs ? 'error' : undefined} hint={m.failedJobs ? `${m.failedJobs} failed` : 'None failed'} />
                <Metric label="Active agents" value={fmtNumber(m.onlineAgents)} hint="Active in the last 15 min" />
              </MetricGrid>

              <div className="grid gap-4 xl:grid-cols-2">
                <Panel title="Verified revenue by day">
                  <TrendChart data={d.charts.revenueTrend} format={(v) => formatMoney(v)} label="Verified revenue" />
                </Panel>
                <Panel title="Inquiries by day">
                  <TrendChart data={d.charts.inquiryTrend} format={(v) => v.toLocaleString()} label="Inquiries" />
                </Panel>
              </div>

              <div className="grid gap-4 lg:grid-cols-3">
                <Panel title="Lead sources">
                  <BarList items={d.charts.sources.map((s) => ({ key: s.name, label: s.name, value: s.value }))} />
                </Panel>
                <Panel title="Open pipeline" actions={<Link to="/pipeline" className="text-xs text-primary hover:underline">Board</Link>}>
                  <BarList items={d.charts.pipeline.map((p) => ({ key: p.stage, label: PIPELINE_STAGE.labels[p.stage as keyof typeof PIPELINE_STAGE.labels] ?? p.stage, value: p.count, tone: p.stage === 'closed_lost' ? 'error' : p.stage === 'closed_won' ? 'success' : undefined }))} empty="No opportunities" />
                </Panel>
                <Panel title="Call outcomes">
                  <BarList items={d.charts.dispositions.map((x) => ({ key: x.disposition, label: CALL_DISPOSITION.labels[x.disposition as keyof typeof CALL_DISPOSITION.labels] ?? x.disposition, value: x.count }))} empty="No calls logged" />
                </Panel>
              </div>

              <Panel title="Agent performance" bodyClass="overflow-x-auto">
                {d.agents.length === 0 ? (
                  <EmptyState title="No agents yet" />
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-line text-left text-xs text-muted">
                        <th scope="col" className="px-3 py-2 font-medium">Agent</th>
                        {['Leads', 'Calls', 'Appointments', 'Won', 'Verified revenue'].map((h) => (
                          <th key={h} scope="col" className="px-3 py-2 text-right font-medium">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {d.agents.map((a) => (
                        <tr key={a.id} className="border-b border-line last:border-0">
                          <td className="px-3 py-2">{a.name}</td>
                          <td className="px-3 py-2 text-right num">{a.leads}</td>
                          <td className="px-3 py-2 text-right num">{a.calls}</td>
                          <td className="px-3 py-2 text-right num">{a.appointments}</td>
                          <td className="px-3 py-2 text-right num">{a.won}</td>
                          <td className="px-3 py-2 text-right num">{a.revenueMinor == null ? 'Not available' : formatMoney(a.revenueMinor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Panel>

              <div className="grid gap-4 lg:grid-cols-3">
                <Panel title="Upcoming appointments" actions={<Link to="/appointments" className="text-xs text-primary hover:underline">All</Link>} bodyClass="p-0">
                  {d.upcomingAppointments.length === 0 ? (
                    <EmptyState title="Nothing scheduled" />
                  ) : (
                    <ul className="divide-y divide-line">
                      {d.upcomingAppointments.map((a) => (
                        <li key={a.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                          <Link to={`/customers/${a.customerId}`} className="min-w-0 truncate hover:underline">
                            {a.customerName} · {a.title}
                          </Link>
                          <span className="shrink-0 text-xs text-muted num">{fmtDateTime(a.startsAt, tz)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Panel>
                <Panel title="My open tasks" actions={<Link to="/tasks?assignee=me" className="text-xs text-primary hover:underline">All</Link>} bodyClass="p-0">
                  {d.myTasks.length === 0 ? (
                    <EmptyState title="No open tasks" />
                  ) : (
                    <ul className="divide-y divide-line">
                      {d.myTasks.map((t) => (
                        <li key={t.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                          <span className="min-w-0 truncate">{t.title}</span>
                          <span className={`shrink-0 text-xs num ${t.dueAt && new Date(t.dueAt) < new Date() ? 'text-error-fg' : 'text-muted'}`}>{t.dueAt ? fmtRelative(t.dueAt) : 'No due date'}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Panel>
                <Panel title="Recent activity" bodyClass="p-0">
                  {d.recentActivity.length === 0 ? (
                    <EmptyState title="No activity yet" />
                  ) : (
                    <ul className="divide-y divide-line">
                      {d.recentActivity.map((a) => (
                        <li key={a.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                          <span className="min-w-0 truncate">
                            <span className="font-medium">{a.actor}</span> <span className="text-muted">{humanize(a.action).toLowerCase()}</span>
                          </span>
                          <span className="shrink-0 text-xs text-muted">{fmtRelative(a.at)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Panel>
              </div>

              <div className="grid gap-4 lg:grid-cols-3">
                <Panel title="GoHighLevel" actions={<Link to="/integrations" className="text-xs text-primary hover:underline">Manage</Link>}>
                  <div className="flex flex-col gap-2 text-sm">
                    <StatusBadge tone={INTEGRATION_TONE[d.integration.status] ?? 'warning'}>{humanize(d.integration.status)}</StatusBadge>
                    <p className="text-muted">
                      {d.integration.locationName ? `Location: ${d.integration.locationName}. ` : ''}Last successful sync {d.integration.lastSuccessAt ? fmtRelative(d.integration.lastSuccessAt) : 'never'}.
                    </p>
                    <p className="text-muted num">
                      {d.integration.pendingJobs} pending · {d.integration.failedJobs} failed jobs
                    </p>
                  </div>
                </Panel>
                <Panel title="Payments" actions={<Link to="/payments" className="text-xs text-primary hover:underline">All</Link>}>
                  {d.payments === null ? (
                    <EmptyState title="Not available">Your role cannot see payment data.</EmptyState>
                  ) : (
                    <BarList items={d.payments.map((p) => ({ key: p.status, label: `${humanize(p.status)} (${p.count})`, value: p.amountMinor, tone: p.status === 'failed' || p.status === 'refunded' ? 'error' : undefined }))} format={(v) => formatMoney(v)} empty="No payments in this period" />
                  )}
                </Panel>
                <Panel title="Customer satisfaction">
                  {d.satisfaction.responses === 0 ? (
                    <EmptyState title="No ratings in this period">Ratings are recorded when tickets are resolved.</EmptyState>
                  ) : (
                    <div className="flex items-baseline gap-2">
                      <span className="text-2xl font-semibold num">{d.satisfaction.average?.toFixed(2)}</span>
                      <span className="text-sm text-muted">/ 5 from {d.satisfaction.responses} resolved tickets</span>
                      <Badge>CSAT</Badge>
                    </div>
                  )}
                </Panel>
              </div>
            </div>
          );
        }}
      </Async>
    </>
  );
}
