import { CALL_DISPOSITION } from '@everthere/shared';
import { PhoneCall, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { DataTable, NoResults, useListState, type Column } from '../components/DataTable';
import { DateRangePicker, useDateRange } from '../components/DateRange';
import { CallCheckDialog, LogCallDialog } from '../components/dialogs';
import { AgentSelect, Gate, labelOf, options } from '../components/domain';
import { Async, Badge, Button, EmptyState, PageHeader, Panel, Select, Tabs } from '../components/ui';
import { qs, useApiQuery, type Page } from '../lib/api';
import { fmtDateTime, fmtRelative } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Call = { id: string; customerId: string; customerName: string; leadId: string | null; direction: 'inbound' | 'outbound'; disposition: string; startedAt: string; durationSec: number | null; notes: string; agent: { id: string; name: string } | null };
type QueueItem = { taskId: string; title: string; dueAt: string | null; priority: string; leadId: string | null; assignee: { id: string; name: string } | null; customer: { id: string; name: string; timezone: string | null; state: string | null } | null; canCallNow: boolean; blockers: string[] };

const duration = (s: number | null) => (s == null ? '—' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);

export function CallsPage() {
  const canLog = useCan('calls.log');
  const [tab, setTab] = useState<'queue' | 'history'>(canLog ? 'queue' : 'history');
  const [logOpen, setLogOpen] = useState(false);
  return (
    <>
      <PageHeader
        title="Calling activity"
        description="Calls are placed and recorded in GoHighLevel. This page holds the callback queue, the pre-call eligibility check and the call log."
        actions={
          <Gate any={['calls.log']}>
            <Button icon={<Plus className="size-4" />} onClick={() => setLogOpen(true)}>
              Log call
            </Button>
          </Gate>
        }
      />
      {canLog && <Tabs tabs={[{ key: 'queue', label: 'Callback queue' }, { key: 'history', label: 'Call log' }]} value={tab} onChange={setTab} />}
      <div className="mt-3">{tab === 'queue' ? <Queue /> : <History />}</div>
      <LogCallDialog open={logOpen} onClose={() => setLogOpen(false)} />
    </>
  );
}

function Queue() {
  const { workspace } = useMe();
  const q = useApiQuery<QueueItem[]>('/calls/queue', { refetchInterval: 60_000 });
  const [calling, setCalling] = useState<QueueItem | null>(null);
  return (
    <Panel title="Callbacks due" bodyClass="p-0" actions={<span className="text-xs text-muted">Eligibility is re-checked against the customer's local time</span>}>
      <Async q={q}>
        {(items) =>
          items.length === 0 ? (
            <EmptyState title="No callbacks waiting">Callback tasks appear here when a customer asks to be called back.</EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {items.map((t) => (
                <li key={t.taskId} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">
                      {t.customer ? (
                        <Link to={`/customers/${t.customer.id}`} className="hover:underline">
                          {t.customer.name}
                        </Link>
                      ) : (
                        'No customer linked'
                      )}
                      {t.priority === 'high' || t.priority === 'urgent' ? <Badge tone="warning" className="ml-2">{t.priority === 'urgent' ? 'Urgent' : 'High'}</Badge> : null}
                    </p>
                    <p className="text-xs text-muted">
                      {t.title}
                      {t.dueAt && (
                        <>
                          {' · due '}
                          <span className={new Date(t.dueAt) < new Date() ? 'text-error-fg' : ''} title={fmtDateTime(t.dueAt, workspace.timezone)}>
                            {fmtRelative(t.dueAt)}
                          </span>
                        </>
                      )}
                      {t.customer?.timezone && ` · customer time ${new Date().toLocaleTimeString('en-US', { timeZone: t.customer.timezone, hour: 'numeric', minute: '2-digit' })}`}
                      {t.assignee && ` · ${t.assignee.name}`}
                    </p>
                    {!t.canCallNow && <p className="mt-0.5 text-xs text-warning-fg">{t.blockers.join(' ')}</p>}
                  </div>
                  <Button size="sm" variant={t.canCallNow ? 'primary' : 'secondary'} disabled={!t.customer} icon={<PhoneCall className="size-3.5" />} onClick={() => setCalling(t)}>
                    {t.canCallNow ? 'Call' : 'Check again'}
                  </Button>
                </li>
              ))}
            </ul>
          )
        }
      </Async>
      {calling?.customer && <CallCheckDialog open onClose={() => setCalling(null)} customerId={calling.customer.id} leadId={calling.leadId ?? undefined} />}
    </Panel>
  );
}

function History() {
  const { workspace } = useMe();
  const range = useDateRange('7d');
  const list = useListState();
  const q = useApiQuery<Page<Call>>(`/calls${qs({ from: range.from, to: range.to, agentId: list.get('agentId'), disposition: list.get('disposition'), page: list.page })}`);
  const columns: Column<Call>[] = [
    { key: 'when', header: 'Started', render: (c) => <span className="num">{fmtDateTime(c.startedAt, workspace.timezone)}</span> },
    { key: 'customer', header: 'Customer', render: (c) => <Link to={`/customers/${c.customerId}`} className="font-medium hover:underline">{c.customerName}</Link> },
    { key: 'dir', header: 'Direction', render: (c) => (c.direction === 'inbound' ? 'Inbound' : 'Outbound') },
    { key: 'disp', header: 'Outcome', render: (c) => labelOf(CALL_DISPOSITION, c.disposition) },
    { key: 'dur', header: 'Duration', align: 'right', render: (c) => <span className="num">{duration(c.durationSec)}</span> },
    { key: 'agent', header: 'Agent', render: (c) => c.agent?.name ?? '—' },
    { key: 'notes', header: 'Notes', optional: true, render: (c) => <span className="line-clamp-1 text-muted">{c.notes || '—'}</span> },
  ];
  return (
    <>
      <div className="mb-3 flex flex-wrap gap-2">
        <DateRangePicker range={range} />
        <Gate any={['leads.view_all']}>
          <AgentSelect aria-label="Agent" value={list.get('agentId')} onChange={(v) => list.set({ agentId: v })} placeholder="All agents" className="w-48" />
        </Gate>
        <Select aria-label="Outcome" value={list.get('disposition')} onChange={(e) => list.set({ disposition: e.target.value })} placeholder="Any outcome" options={options(CALL_DISPOSITION)} className="w-48" />
      </div>
      <DataTable
        label="Calls"
        storageKey="calls"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        onPage={(p) => list.set({ page: String(p) }, false)}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={
          <NoResults filtered={!!(list.get('agentId') || list.get('disposition'))}>
            <EmptyState title="No calls in this period">Logged calls and calls synced from GoHighLevel appear here.</EmptyState>
          </NoResults>
        }
      />
    </>
  );
}
