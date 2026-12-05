import { PRIORITY, SERVICE_CATEGORY, TICKET_STATUS } from '@everthere/shared';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { DataTable, NoResults, useListState, type Column } from '../components/DataTable';
import { NewTicketDialog } from '../components/dialogs';
import { AgentSelect, Gate, labelOf, options, useAgents } from '../components/domain';
import { Async, Badge, Button, Checkbox, Drawer, EmptyState, Field, FormError, Input, KeyValue, PageHeader, Select, StatusBadge, Textarea, useToast, type Tone } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery, type Page } from '../lib/api';
import { fmtDateTime, fmtRelative } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Ticket = { id: string; number: number; issueSummary: string; category: string; priority: string; status: string; customerId: string; customerName: string; assignee: { id: string; name: string } | null; createdAt: string; resolvedAt: string | null };
type TicketDetail = Ticket & {
  description: string;
  resolution: string | null;
  remoteSessionAuthorized: boolean;
  authorizationNote: string | null;
  satisfactionScore: number | null;
  feedback: string | null;
  assignedToId: string | null;
  version: number;
  customer: { id: string; firstName: string; lastName: string; doNotContact: boolean };
  events: { id: string; type: string; fromValue: string | null; toValue: string | null; body: string | null; actorId: string | null; createdAt: string }[];
  actors: { id: string; name: string }[];
};

const TONE: Record<string, Tone> = { open: 'primary', assigned: 'primary', in_progress: 'warning', waiting_for_customer: 'warning', resolved: 'success', closed: 'neutral', cancelled: 'neutral' };

export function TicketsPage() {
  const { workspace } = useMe();
  const list = useListState({ status: 'active' });
  const agents = useAgents();
  const [newOpen, setNewOpen] = useState(false);
  const q = useApiQuery<Page<Ticket>>(`/tickets${qs({ status: list.get('status'), assignee: list.get('assignee'), q: list.get('q'), page: list.page })}`);
  const open = list.get('open');
  const columns: Column<Ticket>[] = [
    { key: 'number', header: '#', render: (t) => <span className="text-muted num">{t.number}</span> },
    { key: 'issue', header: 'Issue', render: (t) => <span className="font-medium">{t.issueSummary}</span> },
    { key: 'customer', header: 'Customer', render: (t) => t.customerName },
    { key: 'category', header: 'Category', optional: true, render: (t) => labelOf(SERVICE_CATEGORY, t.category) },
    { key: 'priority', header: 'Priority', render: (t) => (t.priority === 'urgent' || t.priority === 'high' ? <Badge tone={t.priority === 'urgent' ? 'error' : 'warning'}>{labelOf(PRIORITY, t.priority)}</Badge> : labelOf(PRIORITY, t.priority)) },
    { key: 'status', header: 'Status', render: (t) => <StatusBadge tone={TONE[t.status] ?? 'neutral'}>{labelOf(TICKET_STATUS, t.status)}</StatusBadge> },
    { key: 'assignee', header: 'Assignee', render: (t) => t.assignee?.name ?? 'Unassigned' },
    { key: 'created', header: 'Opened', render: (t) => <span title={fmtDateTime(t.createdAt, workspace.timezone)}>{fmtRelative(t.createdAt)}</span> },
  ];
  return (
    <>
      <PageHeader
        title="Support tickets"
        description="Remote sessions are only started by the customer, with their consent recorded on the ticket. This system never opens remote access itself."
        actions={
          <Gate any={['tickets.edit']}>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setNewOpen(true)}>
              New ticket
            </Button>
          </Gate>
        }
      />
      <div className="mb-3 flex flex-wrap gap-2">
        <Input type="search" aria-label="Search tickets" placeholder="Search issue — press Enter" defaultValue={list.get('q')} onKeyDown={(e) => e.key === 'Enter' && list.set({ q: e.currentTarget.value })} className="w-60" />
        <Select aria-label="Status" value={list.get('status')} onChange={(e) => list.set({ status: e.target.value })} options={[{ value: 'active', label: 'All unresolved' }, ...options(TICKET_STATUS)]} className="w-48" />
        <Select
          aria-label="Assignee"
          value={list.get('assignee')}
          onChange={(e) => list.set({ assignee: e.target.value })}
          placeholder="Anyone"
          options={[{ value: 'me', label: 'Assigned to me' }, { value: 'unassigned', label: 'Unassigned' }, ...agents.map((a) => ({ value: a.id, label: a.name }))]}
          className="w-44"
        />
      </div>
      <DataTable
        label="Support tickets"
        storageKey="tickets"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        onPage={(p) => list.set({ page: String(p) }, false)}
        onRowClick={(t) => list.set({ open: t.id }, false)}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={
          <NoResults filtered={!!(list.get('q') || list.get('assignee') || list.get('status') !== 'active')}>
            <EmptyState title="No open tickets" />
          </NoResults>
        }
      />
      <NewTicketDialog open={newOpen} onClose={() => setNewOpen(false)} />
      {open && <TicketDrawer id={open} onClose={() => list.set({ open: null }, false)} />}
    </>
  );
}

function TicketDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useApiQuery<TicketDetail>(`/tickets/${id}`);
  return (
    <Drawer open onClose={onClose} title={q.data ? `#${q.data.number} ${q.data.issueSummary}` : 'Ticket'}>
      <Async q={q}>{(t) => <TicketBody key={t.version} t={t} />}</Async>
    </Drawer>
  );
}

function TicketBody({ t }: { t: TicketDetail }) {
  const { workspace } = useMe();
  const toast = useToast();
  const canEdit = useCan('tickets.edit');
  const [f, setF] = useState({
    status: t.status,
    priority: t.priority,
    assignedToId: t.assignedToId ?? '',
    resolution: t.resolution ?? '',
    remoteSessionAuthorized: t.remoteSessionAuthorized,
    authorizationNote: t.authorizationNote ?? '',
    satisfactionScore: t.satisfactionScore ? String(t.satisfactionScore) : '',
    feedback: t.feedback ?? '',
  });
  const [note, setNote] = useState('');
  const save = useApiMutation(
    () =>
      api.patch(`/tickets/${t.id}`, {
        status: f.status,
        priority: f.priority,
        assignedToId: f.assignedToId || null,
        resolution: f.resolution.trim() || undefined,
        remoteSessionAuthorized: f.remoteSessionAuthorized,
        authorizationNote: f.authorizationNote.trim() || undefined,
        satisfactionScore: f.satisfactionScore ? Number(f.satisfactionScore) : null,
        feedback: f.feedback.trim() || undefined,
        version: t.version,
      }),
    ['/tickets', '/dashboard'],
  );
  const addNote = useApiMutation(() => api.post(`/tickets/${t.id}/notes`, { body: note }), ['/tickets']);
  const actor = (aid: string | null) => t.actors.find((a) => a.id === aid)?.name ?? 'System';
  const closing = f.status === 'resolved' || f.status === 'closed';
  return (
    <div className="flex flex-col gap-5">
      <KeyValue
        items={[
          ['Customer', <Link key="c" to={`/customers/${t.customer.id}`} className="text-primary hover:underline">{t.customer.firstName} {t.customer.lastName}</Link>],
          ['Category', labelOf(SERVICE_CATEGORY, t.category)],
          ['Opened', fmtDateTime(t.createdAt, workspace.timezone)],
          ['Resolved', fmtDateTime(t.resolvedAt, workspace.timezone)],
        ]}
      />
      {t.description && <p className="text-sm whitespace-pre-wrap">{t.description}</p>}
      {canEdit ? (
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(undefined, { onSuccess: () => toast('Ticket updated') });
          }}
        >
          <Field label="Status">
            <Select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })} options={options(TICKET_STATUS)} />
          </Field>
          <Field label="Priority">
            <Select value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })} options={options(PRIORITY)} />
          </Field>
          <Field label="Assignee" className="sm:col-span-2">
            <AgentSelect value={f.assignedToId} onChange={(v) => setF({ ...f, assignedToId: v })} />
          </Field>
          <Field label="Resolution" required={closing} hint="Required before resolving" className="sm:col-span-2">
            <Textarea value={f.resolution} onChange={(e) => setF({ ...f, resolution: e.target.value })} />
          </Field>
          <fieldset className="flex flex-col gap-2 rounded border border-line p-3 sm:col-span-2">
            <legend className="px-1 text-xs font-medium">Remote session</legend>
            <Checkbox label="The customer authorized a remote session they started themselves" checked={f.remoteSessionAuthorized} onChange={(v) => setF({ ...f, remoteSessionAuthorized: v })} />
            {f.remoteSessionAuthorized && (
              <Field label="How it was authorized" required hint="Who agreed, when, and which tool the customer opened">
                <Input value={f.authorizationNote} onChange={(e) => setF({ ...f, authorizationNote: e.target.value })} />
              </Field>
            )}
          </fieldset>
          {closing && (
            <>
              <Field label="Customer satisfaction (1–5)">
                <Select value={f.satisfactionScore} onChange={(e) => setF({ ...f, satisfactionScore: e.target.value })} placeholder="Not asked" options={['1', '2', '3', '4', '5'].map((v) => ({ value: v, label: v }))} />
              </Field>
              <Field label="Customer feedback">
                <Input value={f.feedback} onChange={(e) => setF({ ...f, feedback: e.target.value })} />
              </Field>
            </>
          )}
          <div className="flex flex-col gap-2 sm:col-span-2">
            <FormError error={save.error} />
            <Button type="submit" variant="primary" loading={save.isPending} className="self-start">
              Save ticket
            </Button>
          </div>
        </form>
      ) : (
        <KeyValue items={[['Status', labelOf(TICKET_STATUS, t.status)], ['Resolution', t.resolution]]} />
      )}
      <section>
        <h3 className="mb-2">Activity</h3>
        {canEdit && (
          <form
            className="mb-3 flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              addNote.mutate(undefined, { onSuccess: () => setNote('') });
            }}
          >
            <Textarea aria-label="Add a note" placeholder="Add an internal note" value={note} onChange={(e) => setNote(e.target.value)} />
            <FormError error={addNote.error} />
            <Button type="submit" size="sm" disabled={!note.trim()} loading={addNote.isPending} className="self-start">
              Add note
            </Button>
          </form>
        )}
        <ol className="flex flex-col gap-2 text-sm">
          {[...t.events].reverse().map((e) => (
            <li key={e.id} className="border-l-2 border-line pl-3">
              <p>
                <span className="font-medium">{actor(e.actorId)}</span>{' '}
                {e.type === 'status'
                  ? `changed status to ${labelOf(TICKET_STATUS, e.toValue)}`
                  : e.type === 'assigned'
                    ? 'changed the assignee'
                    : e.type === 'authorization'
                      ? e.toValue === 'true'
                        ? 'recorded remote-session authorization'
                        : 'withdrew remote-session authorization'
                      : e.type === 'feedback'
                        ? `recorded satisfaction ${e.toValue}/5`
                        : e.type === 'created'
                          ? 'opened the ticket'
                          : 'added a note'}
                <span className="text-xs text-muted"> · {fmtDateTime(e.createdAt, workspace.timezone)}</span>
              </p>
              {e.body && <p className="mt-0.5 whitespace-pre-wrap text-muted">{e.body}</p>}
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
