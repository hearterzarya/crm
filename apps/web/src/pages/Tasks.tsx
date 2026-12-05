import { PRIORITY, TASK_STATUS, TASK_TYPE } from '@everthere/shared';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { DataTable, NoResults, useListState, type Column } from '../components/DataTable';
import { NewTaskDialog } from '../components/dialogs';
import { Gate, labelOf, options, useAgents } from '../components/domain';
import { FormDialog } from '../components/FormDialog';
import { Badge, Button, EmptyState, PageHeader, Select, useToast } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery, type Page } from '../lib/api';
import { fmtDateTime, fmtRelative, toLocalInput } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Task = { id: string; title: string; description: string; type: string; priority: string; status: string; dueAt: string | null; remindAt: string | null; customerId: string | null; customerName: string | null; assigneeId: string | null; assignee: { id: string; name: string } | null; completedAt: string | null };

export function TasksPage() {
  const { workspace } = useMe();
  const toast = useToast();
  const list = useListState({ status: 'active' });
  const canEdit = useCan('tasks.edit');
  const canViewAll = useCan('leads.view_all');
  const agents = useAgents();
  const [newOpen, setNewOpen] = useState(false);
  const [editing, setEditing] = useState<Task | null>(null);
  const q = useApiQuery<Page<Task>>(`/tasks${qs({ status: list.get('status'), type: list.get('type'), assignee: list.get('assignee'), due: list.get('due'), page: list.page })}`);
  const update = useApiMutation((b: { id: string; status: string }) => api.patch(`/tasks/${b.id}`, { status: b.status }), ['/tasks', '/dashboard', '/calls/queue']);
  const overdue = (t: Task) => t.dueAt && !t.completedAt && new Date(t.dueAt) < new Date();
  const columns: Column<Task>[] = [
    {
      key: 'done',
      header: 'Done',
      render: (t) => (
        <input
          type="checkbox"
          aria-label={`Mark ${t.title} done`}
          className="size-4 accent-[var(--primary)]"
          checked={t.status === 'done'}
          disabled={!canEdit || t.status === 'cancelled' || update.isPending}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => update.mutate({ id: t.id, status: e.target.checked ? 'done' : 'open' }, { onSuccess: () => toast(e.target.checked ? 'Task completed' : 'Task reopened'), onError: (err) => toast(err.message, 'error') })}
        />
      ),
    },
    { key: 'title', header: 'Task', render: (t) => <span className={t.status === 'done' ? 'text-muted line-through' : 'font-medium'}>{t.title}</span> },
    { key: 'type', header: 'Type', render: (t) => labelOf(TASK_TYPE, t.type) },
    { key: 'priority', header: 'Priority', render: (t) => (t.priority === 'urgent' || t.priority === 'high' ? <Badge tone={t.priority === 'urgent' ? 'error' : 'warning'}>{labelOf(PRIORITY, t.priority)}</Badge> : labelOf(PRIORITY, t.priority)) },
    {
      key: 'due',
      header: 'Due',
      render: (t) => (t.dueAt ? <span className={overdue(t) ? 'text-error-fg' : ''} title={fmtDateTime(t.dueAt, workspace.timezone)}>{fmtRelative(t.dueAt)}</span> : '—'),
    },
    { key: 'customer', header: 'Customer', render: (t) => (t.customerId ? <Link to={`/customers/${t.customerId}`} onClick={(e) => e.stopPropagation()} className="hover:underline">{t.customerName}</Link> : '—') },
    { key: 'assignee', header: 'Assignee', render: (t) => t.assignee?.name ?? 'Unassigned' },
    { key: 'status', header: 'Status', optional: true, render: (t) => labelOf(TASK_STATUS, t.status) },
  ];
  const filtered = !!(list.get('type') || list.get('assignee') || list.get('due') || list.get('status') !== 'active');
  return (
    <>
      <PageHeader
        title="Tasks"
        description="Follow-ups, callbacks and reminders. Callback tasks can only be created for customers who may be called."
        actions={
          <Gate any={['tasks.edit']}>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setNewOpen(true)}>
              New task
            </Button>
          </Gate>
        }
      />
      <div className="mb-3 flex flex-wrap gap-2">
        <Select aria-label="Status" value={list.get('status')} onChange={(e) => list.set({ status: e.target.value })} options={[{ value: 'active', label: 'Open and in progress' }, ...options(TASK_STATUS)]} className="w-48" />
        <Select aria-label="Due" value={list.get('due')} onChange={(e) => list.set({ due: e.target.value })} placeholder="Any due date" options={[{ value: 'overdue', label: 'Overdue' }, { value: 'today', label: 'Due in 24 hours' }, { value: 'upcoming', label: 'Later' }]} className="w-40" />
        <Select aria-label="Type" value={list.get('type')} onChange={(e) => list.set({ type: e.target.value })} placeholder="Any type" options={options(TASK_TYPE)} className="w-36" />
        {canViewAll && (
          <Select
            aria-label="Assignee"
            value={list.get('assignee')}
            onChange={(e) => list.set({ assignee: e.target.value })}
            placeholder="Anyone"
            options={[{ value: 'me', label: 'Assigned to me' }, { value: 'unassigned', label: 'Unassigned' }, ...agents.map((a) => ({ value: a.id, label: a.name }))]}
            className="w-44"
          />
        )}
      </div>
      <DataTable
        label="Tasks"
        storageKey="tasks"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        onPage={(p) => list.set({ page: String(p) }, false)}
        onRowClick={canEdit ? setEditing : undefined}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={
          <NoResults filtered={filtered}>
            <EmptyState title="No open tasks">Tasks appear here when you create them, when a customer requests a callback, or when an automation adds one.</EmptyState>
          </NoResults>
        }
      />
      <NewTaskDialog open={newOpen} onClose={() => setNewOpen(false)} />
      {editing && (
        <FormDialog
          open
          onClose={() => setEditing(null)}
          title="Edit task"
          fields={[
            { name: 'title', label: 'Title', required: true, wide: true },
            { name: 'status', label: 'Status', type: 'select', required: true, options: options(TASK_STATUS) },
            { name: 'priority', label: 'Priority', type: 'select', required: true, options: options(PRIORITY) },
            { name: 'dueAt', label: 'Due', type: 'datetime' },
            { name: 'remindAt', label: 'Remind at', type: 'datetime' },
            { name: 'assigneeId', label: 'Assignee', type: 'agent' },
            { name: 'description', label: 'Details', type: 'textarea', wide: true },
          ]}
          initial={{
            title: editing.title,
            status: editing.status,
            priority: editing.priority,
            dueAt: editing.dueAt ? toLocalInput(editing.dueAt, workspace.timezone) : '',
            remindAt: editing.remindAt ? toLocalInput(editing.remindAt, workspace.timezone) : '',
            assigneeId: editing.assigneeId ?? '',
            description: editing.description,
          }}
          // Cleared optional fields are sent as null so they are actually removed.
          submit={(b) => api.patch(`/tasks/${editing.id}`, { dueAt: null, remindAt: null, assigneeId: null, description: '', ...b })}
          invalidates={['/tasks', '/dashboard', '/calls/queue']}
          onDone={() => toast('Task updated')}
        />
      )}
    </>
  );
}
