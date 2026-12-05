import { useState } from 'react';
import { DataTable, NoResults, useListState, type Column } from '../components/DataTable';
import { DateRangePicker, useDateRange } from '../components/DateRange';
import { Badge, EmptyState, Input, PageHeader } from '../components/ui';
import { qs, useApiQuery, type Page } from '../lib/api';
import { fmtDateTime, humanize } from '../lib/format';
import { useMe } from '../lib/session';

type Entry = { id: string; actor: string; actorType: string; action: string; entityType: string; entityId: string | null; changes: Record<string, { from: unknown; to: unknown } | unknown> | null; ip: string | null; requestId: string | null; createdAt: string };

const isChange = (v: unknown): v is { from: unknown; to: unknown } => !!v && typeof v === 'object' && 'to' in v;
const show = (v: unknown) => (v == null ? '—' : Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Append-only record of who changed what. Entries cannot be edited or deleted from the application. */
export function AuditPage() {
  const { workspace } = useMe();
  const range = useDateRange('7d');
  const list = useListState();
  const [expanded, setExpanded] = useState<string | null>(null);
  const q = useApiQuery<Page<Entry>>(`/audit-logs${qs({ from: range.from, to: range.to, action: list.get('action'), entityType: list.get('entityType'), entityId: list.get('entityId'), page: list.page, pageSize: 50 })}`);
  const columns: Column<Entry>[] = [
    { key: 'when', header: 'When', render: (e) => <span className="whitespace-nowrap num">{fmtDateTime(e.createdAt, workspace.timezone)}</span> },
    { key: 'actor', header: 'Who', render: (e) => (e.actorType === 'user' ? e.actor : <Badge>{e.actor}</Badge>) },
    { key: 'action', header: 'Action', render: (e) => <code className="text-xs">{e.action}</code> },
    { key: 'entity', header: 'Record', render: (e) => <span className="text-muted">{humanize(e.entityType)}{e.entityId && <code className="ml-1 text-2xs">{e.entityId.slice(0, 8)}</code>}</span> },
    {
      key: 'changes',
      header: 'Changes',
      render: (e) => {
        const entries = Object.entries(e.changes ?? {});
        if (!entries.length) return '—';
        const open = expanded === e.id;
        const visible = open ? entries : entries.slice(0, 2);
        return (
          <div className="max-w-md text-xs">
            {visible.map(([k, v]) => (
              <p key={k} className="truncate">
                <span className="text-muted">{k}:</span> {isChange(v) ? `${show(v.from)} → ${show(v.to)}` : show(v)}
              </p>
            ))}
            {entries.length > 2 && (
              <button type="button" className="text-primary hover:underline" onClick={(ev) => {
                  ev.stopPropagation();
                  setExpanded(open ? null : e.id);
                }}>
                {open ? 'Show less' : `${entries.length - 2} more`}
              </button>
            )}
          </div>
        );
      },
    },
    { key: 'request', header: 'Request', optional: true, render: (e) => <code className="text-2xs text-muted">{e.requestId ?? '—'}</code> },
    { key: 'ip', header: 'IP', optional: true, render: (e) => <span className="text-xs text-muted">{e.ip ?? '—'}</span> },
  ];
  const filtered = !!(list.get('action') || list.get('entityType') || list.get('entityId'));
  return (
    <>
      <PageHeader title="Audit logs" description="An append-only record of sign-ins, changes, exports, consent and integration activity. It cannot be edited from the application." />
      <div className="mb-3 flex flex-wrap gap-2">
        <DateRangePicker range={range} />
        <Input type="search" aria-label="Action starts with" placeholder="Action, e.g. payment. — Enter" defaultValue={list.get('action')} onKeyDown={(e) => e.key === 'Enter' && list.set({ action: e.currentTarget.value.trim() })} className="w-56" />
        <Input type="search" aria-label="Record type" placeholder="Record type, e.g. customer — Enter" defaultValue={list.get('entityType')} onKeyDown={(e) => e.key === 'Enter' && list.set({ entityType: e.currentTarget.value.trim() })} className="w-56" />
        <Input type="search" aria-label="Record ID" placeholder="Record ID — Enter" defaultValue={list.get('entityId')} onKeyDown={(e) => e.key === 'Enter' && list.set({ entityId: e.currentTarget.value.trim() })} className="w-56" />
      </div>
      <DataTable
        label="Audit log"
        storageKey="audit"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        pageSize={50}
        onPage={(p) => list.set({ page: String(p) }, false)}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={
          <NoResults filtered={filtered}>
            <EmptyState title="No activity in this period" />
          </NoResults>
        }
      />
    </>
  );
}
