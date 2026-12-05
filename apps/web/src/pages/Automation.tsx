import { LEAD_STATUS, PRIORITY, TASK_TYPE, WORKFLOW_ACTION, WORKFLOW_TRIGGER, type WorkflowActionType } from '@everthere/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Gate, labelOf, options, useAgents } from '../components/domain';
import { Async, Badge, Button, Dialog, Drawer, EmptyState, Field, FormError, IconButton, Input, PageHeader, Panel, Select, StatusBadge, Tabs, useToast, type Tone } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery, type Page } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Condition = { field: string; op: 'eq' | 'neq' | 'in' | 'is_set' | 'is_not_set'; value?: string | boolean | string[] };
type Action = { type: WorkflowActionType; params: Record<string, string | number | boolean | null> };
type Definition = { conditions: Condition[]; actions: Action[] };
type Workflow = { id: string; name: string; trigger: string; status: 'draft' | 'active' | 'paused'; publishedVersionId: string | null; createdAt: string; last7d: Record<string, number> };
type LogLine = { step?: number | string; ok: boolean; detail: string };
type Execution = { id: string; status: string; isTest: boolean; startedAt: string; error: string | null; log: LogLine[]; versionId: string };
type WorkflowDetail = Workflow & { versions: { id: string; version: number; definition: Definition; publishedAt: string | null; createdAt: string }[]; executions: Execution[] };

const STATUS_TONE: Record<string, Tone> = { active: 'success', paused: 'warning', draft: 'neutral' };
const EXEC_TONE: Record<string, Tone> = { succeeded: 'success', failed: 'error', skipped: 'neutral', test: 'primary' };

const CONDITION_FIELDS: { value: string; label: string; kind: 'text' | 'bool' | 'lead_status' }[] = [
  { value: 'lead.status', label: 'Lead status', kind: 'lead_status' },
  { value: 'lead.origin', label: 'Lead origin', kind: 'text' },
  { value: 'lead.requestedService', label: 'Requested service', kind: 'text' },
  { value: 'lead.sourceId', label: 'Lead source ID', kind: 'text' },
  { value: 'lead.assignedToId', label: 'Lead owner', kind: 'text' },
  { value: 'lead.callbackRequested', label: 'Callback requested', kind: 'bool' },
  { value: 'eligibility.phone', label: 'Eligible for a call now', kind: 'bool' },
  { value: 'appointment.status', label: 'Appointment status', kind: 'text' },
  { value: 'payment.status', label: 'Payment status', kind: 'text' },
  { value: 'membership.status', label: 'Membership status', kind: 'text' },
  { value: 'context.businessHours', label: 'Within business hours', kind: 'bool' },
];
const OPS = [
  { value: 'eq', label: 'is' },
  { value: 'neq', label: 'is not' },
  { value: 'in', label: 'is one of' },
  { value: 'is_set', label: 'is set' },
  { value: 'is_not_set', label: 'is not set' },
];

export function AutomationPage() {
  const toast = useToast();
  const q = useApiQuery<Workflow[]>('/workflows');
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  return (
    <>
      <PageHeader
        title="Automation"
        description="Workflows run on events inside this CRM. They can create tasks, assign, notify and queue GoHighLevel syncs; they never call, text or email a customer."
        actions={
          <Gate any={['workflows.edit']}>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>
              New workflow
            </Button>
          </Gate>
        }
      />
      <Panel bodyClass="p-0">
        <Async q={q}>
          {(items) =>
            items.length === 0 ? (
              <EmptyState title="No workflows yet">For example: when a new eligible inquiry arrives, assign it round-robin and create a follow-up task.</EmptyState>
            ) : (
              <ul className="divide-y divide-line">
                {items.map((w) => (
                  <li key={w.id}>
                    <button type="button" onClick={() => setOpen(w.id)} className="flex w-full flex-wrap items-center gap-3 px-3 py-2.5 text-left hover:bg-subtle">
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium">{w.name}</span>
                        <span className="block text-xs text-muted">When: {labelOf(WORKFLOW_TRIGGER, w.trigger)}</span>
                      </span>
                      <span className="text-xs text-muted num">
                        7 days: {w.last7d.succeeded ?? 0} ran · {w.last7d.skipped ?? 0} skipped
                        {w.last7d.failed ? <span className="text-error-fg"> · {w.last7d.failed} failed</span> : null}
                      </span>
                      <StatusBadge tone={STATUS_TONE[w.status] ?? 'neutral'}>{w.status === 'draft' ? 'Draft' : w.status === 'active' ? 'Active' : 'Paused'}</StatusBadge>
                    </button>
                  </li>
                ))}
              </ul>
            )
          }
        </Async>
      </Panel>
      {creating && (
        <WorkflowEditor
          onClose={() => setCreating(false)}
          onSaved={(id) => {
            toast('Draft saved');
            setCreating(false);
            if (id) setOpen(id);
          }}
        />
      )}
      {open && <WorkflowDrawer id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function WorkflowDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const toast = useToast();
  const { workspace } = useMe();
  const canEdit = useCan('workflows.edit');
  const q = useApiQuery<WorkflowDetail>(`/workflows/${id}`);
  const [tab, setTab] = useState<'definition' | 'runs' | 'versions'>('definition');
  const [editing, setEditing] = useState(false);
  const [testing, setTesting] = useState(false);
  const publish = useApiMutation(() => api.post<{ version: number }>(`/workflows/${id}/publish`), ['/workflows']);
  const setStatus = useApiMutation((status: 'active' | 'paused') => api.post(`/workflows/${id}/status`, { status }), ['/workflows']);
  const retry = useApiMutation((execId: string) => api.post(`/workflow-executions/${execId}/retry`), ['/workflows']);
  const w = q.data;
  const latest = w?.versions[0];
  const published = w?.versions.find((v) => v.id === w.publishedVersionId);
  const hasDraft = !!latest && latest.id !== w?.publishedVersionId;
  return (
    <Drawer
      open
      onClose={onClose}
      title={w?.name ?? 'Workflow'}
      actions={
        w &&
        canEdit && (
          <>
            {w.status === 'active' && (
              <Button size="sm" loading={setStatus.isPending} onClick={() => setStatus.mutate('paused', { onSuccess: () => toast('Workflow paused'), onError: (e) => toast(e.message, 'error') })}>
                Pause
              </Button>
            )}
            {w.status === 'paused' && (
              <Button size="sm" loading={setStatus.isPending} onClick={() => setStatus.mutate('active', { onSuccess: () => toast('Workflow resumed'), onError: (e) => toast(e.message, 'error') })}>
                Resume
              </Button>
            )}
          </>
        )
      }
    >
      <Async q={q}>
        {(w) => (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <StatusBadge tone={STATUS_TONE[w.status] ?? 'neutral'}>{w.status}</StatusBadge>
              <span className="text-muted">
                {published ? `Running version ${published.version}` : 'Not published'}
                {hasDraft && ` · draft version ${latest!.version} not yet published`}
              </span>
            </div>
            {canEdit && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => setEditing(true)}>
                  Edit draft
                </Button>
                <Button size="sm" onClick={() => setTesting(true)}>
                  Test
                </Button>
                {hasDraft && (
                  <Button size="sm" variant="primary" loading={publish.isPending} onClick={() => publish.mutate(undefined, { onSuccess: (r) => toast(`Version ${r.version} published`), onError: (e) => toast(e.message, 'error') })}>
                    Publish version {latest!.version}
                  </Button>
                )}
              </div>
            )}
            <Tabs tabs={[{ key: 'definition', label: 'Latest version' }, { key: 'runs', label: 'Runs' }, { key: 'versions', label: 'Versions' }]} value={tab} onChange={setTab} />
            {tab === 'definition' && latest && <DefinitionView trigger={w.trigger} def={latest.definition} />}
            {tab === 'runs' &&
              (w.executions.length === 0 ? (
                <EmptyState title="No runs yet" />
              ) : (
                <ul className="flex flex-col gap-2">
                  {w.executions.map((e) => (
                    <li key={e.id} className="rounded border border-line p-2.5 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span>
                          <StatusBadge tone={EXEC_TONE[e.status] ?? 'neutral'}>{e.isTest ? 'Test run' : e.status}</StatusBadge>
                          <span className="ml-2 text-xs text-muted">{fmtDateTime(e.startedAt, workspace.timezone)}</span>
                        </span>
                        {e.status === 'failed' && canEdit && (
                          <Button size="sm" loading={retry.isPending && retry.variables === e.id} onClick={() => retry.mutate(e.id, { onSuccess: () => toast('Retry queued'), onError: (err) => toast(err.message, 'error') })}>
                            Retry
                          </Button>
                        )}
                      </div>
                      {e.error && <p className="mt-1 text-xs text-error-fg">{e.error}</p>}
                      <RunLog log={e.log} />
                    </li>
                  ))}
                </ul>
              ))}
            {tab === 'versions' && (
              <ul className="flex flex-col gap-1 text-sm">
                {w.versions.map((v) => (
                  <li key={v.id} className="flex justify-between">
                    <span>
                      Version {v.version}
                      {v.id === w.publishedVersionId && (
                        <Badge tone="success" className="ml-2">
                          Live
                        </Badge>
                      )}
                    </span>
                    <span className="text-xs text-muted">
                      saved {fmtDateTime(v.createdAt, workspace.timezone)}
                      {v.publishedAt && ` · published ${fmtDateTime(v.publishedAt, workspace.timezone)}`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {editing && latest && <WorkflowEditor workflow={w} def={latest.definition} onClose={() => setEditing(false)} onSaved={() => {
                  toast('Draft saved');
                  setEditing(false);
                }} />}
            {testing && <TestDialog id={w.id} onClose={() => setTesting(false)} />}
          </div>
        )}
      </Async>
    </Drawer>
  );
}

function RunLog({ log }: { log: LogLine[] }) {
  if (!log.length) return null;
  return (
    <ul className="mt-1.5 flex flex-col gap-0.5 text-xs">
      {log.map((l, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: read-only test log, never reordered.
        <li key={i} className={l.ok ? 'text-muted' : 'text-error-fg'}>
          {l.ok ? '✓' : '✗'} {l.detail}
        </li>
      ))}
    </ul>
  );
}

function DefinitionView({ trigger, def }: { trigger: string; def: Definition }) {
  const fieldLabel = (f: string) => CONDITION_FIELDS.find((c) => c.value === f)?.label ?? f;
  const opLabel = (o: string) => OPS.find((x) => x.value === o)?.label ?? o;
  return (
    <ol className="flex flex-col gap-3 text-sm">
      <li>
        <p className="text-xs font-medium text-muted uppercase">When</p>
        <p>{labelOf(WORKFLOW_TRIGGER, trigger)}</p>
      </li>
      <li>
        <p className="text-xs font-medium text-muted uppercase">Only if</p>
        {def.conditions.length === 0 ? (
          <p className="text-muted">Always</p>
        ) : (
          <ul>
            {def.conditions.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: read-only rendering of a saved version.
              <li key={i}>
                {fieldLabel(c.field)} {opLabel(c.op)} {c.value === undefined ? '' : Array.isArray(c.value) ? c.value.join(', ') : String(c.value)}
              </li>
            ))}
          </ul>
        )}
      </li>
      <li>
        <p className="text-xs font-medium text-muted uppercase">Then</p>
        <ol className="list-decimal pl-5">
          {def.actions.map((a, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: read-only rendering of a saved version.
            <li key={i}>
              {labelOf(WORKFLOW_ACTION, a.type)}
              {Object.keys(a.params).length > 0 && (
                <span className="text-muted">
                  {' '}
                  ({Object.entries(a.params)
                    .filter(([, v]) => v !== '' && v != null)
                    .map(([k, v]) => `${k}: ${v}`)
                    .join(', ')}
                  )
                </span>
              )}
            </li>
          ))}
        </ol>
      </li>
    </ol>
  );
}

const DEFAULT_PARAMS: Record<WorkflowActionType, Action['params']> = {
  assign_agent: { agentId: 'round_robin' },
  create_task: { title: 'Follow up', taskType: 'follow_up', priority: 'normal', dueInHours: 24 },
  update_lead_status: { status: 'qualified' },
  add_tag: { tag: '' },
  create_opportunity: { name: 'Support plan' },
  notify: { to: 'lead_owner', title: '', body: '' },
  record_activity: { note: '' },
  sync_to_ghl: {},
};

function WorkflowEditor({ workflow, def, onClose, onSaved }: { workflow?: Workflow; def?: Definition; onClose: () => void; onSaved: (id?: string) => void }) {
  const agents = useAgents();
  const [name, setName] = useState(workflow?.name ?? '');
  const [trigger, setTrigger] = useState(workflow?.trigger ?? 'lead.created');
  const [conditions, setConditions] = useState<Condition[]>(def?.conditions ?? []);
  const [actions, setActions] = useState<Action[]>(def?.actions ?? [{ type: 'create_task', params: DEFAULT_PARAMS.create_task }]);
  const save = useApiMutation(() => {
    const body = { name, trigger, definition: { conditions, actions } };
    return workflow ? api.put<{ id?: string }>(`/workflows/${workflow.id}`, body) : api.post<{ id?: string }>('/workflows', body);
  }, ['/workflows']);
  const setCond = (i: number, patch: Partial<Condition>) => setConditions((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const setAction = (i: number, patch: Partial<Action>) => setActions((as) => as.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  const setParam = (i: number, k: string, v: string | number) => setActions((as) => as.map((a, j) => (j === i ? { ...a, params: { ...a.params, [k]: v } } : a)));
  const condValue = (c: Condition) => (Array.isArray(c.value) ? c.value.join(', ') : c.value === undefined ? '' : String(c.value));
  const parseValue = (c: Condition, raw: string): Condition['value'] => {
    const kind = CONDITION_FIELDS.find((f) => f.value === c.field)?.kind;
    if (kind === 'bool') return raw === 'true';
    if (c.op === 'in') return raw.split(',').map((s) => s.trim()).filter(Boolean);
    return raw;
  };
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={workflow ? `Edit ${workflow.name}` : 'New workflow'}
      description="Saving creates a new draft version. The live version keeps running until you publish."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: (r) => onSaved(r.id) })}>
            Save draft
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required error={save.error?.fieldError('name')}>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="When this happens">
            <Select value={trigger} onChange={(e) => setTrigger(e.target.value)} options={options(WORKFLOW_TRIGGER)} disabled={workflow?.status === 'active'} />
          </Field>
        </div>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-xs font-medium">Only if all of these are true</legend>
          {conditions.map((c, i) => {
            const kind = CONDITION_FIELDS.find((f) => f.value === c.field)?.kind;
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows are fully controlled by `conditions` state and hold no local state.
              <div key={i} className="flex flex-wrap items-center gap-2">
                <Select aria-label="Field" value={c.field} onChange={(e) => setCond(i, { field: e.target.value, value: undefined })} options={CONDITION_FIELDS} className="w-52" />
                <Select aria-label="Operator" value={c.op} onChange={(e) => setCond(i, { op: e.target.value as Condition['op'] })} options={kind === 'bool' ? OPS.filter((o) => o.value === 'eq') : OPS} className="w-32" />
                {c.op !== 'is_set' && c.op !== 'is_not_set' &&
                  (kind === 'bool' ? (
                    <Select aria-label="Value" value={condValue(c)} onChange={(e) => setCond(i, { value: e.target.value === 'true' })} options={[{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]} placeholder="Choose" className="w-28" />
                  ) : kind === 'lead_status' && c.op !== 'in' ? (
                    <Select aria-label="Value" value={condValue(c)} onChange={(e) => setCond(i, { value: e.target.value })} options={options(LEAD_STATUS)} placeholder="Choose" className="w-52" />
                  ) : (
                    <Input aria-label="Value" value={condValue(c)} onChange={(e) => setCond(i, { value: parseValue(c, e.target.value) })} placeholder={c.op === 'in' ? 'Comma-separated values' : 'Value'} className="w-52" />
                  ))}
                <IconButton label="Remove condition" onClick={() => setConditions((cs) => cs.filter((_, j) => j !== i))}>
                  <Trash2 className="size-4" />
                </IconButton>
              </div>
            );
          })}
          <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} className="self-start" onClick={() => setConditions((cs) => [...cs, { field: 'lead.status', op: 'eq', value: 'new_inquiry' }])}>
            Add condition
          </Button>
        </fieldset>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-xs font-medium">Then do this, in order</legend>
          {actions.map((a, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are fully controlled by `actions` state and hold no local state.
            <div key={i} className="flex flex-col gap-2 rounded border border-line p-2.5">
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted num">{i + 1}.</span>
                <Select aria-label="Action" value={a.type} onChange={(e) => setAction(i, { type: e.target.value as WorkflowActionType, params: DEFAULT_PARAMS[e.target.value as WorkflowActionType] })} options={options(WORKFLOW_ACTION)} className="w-60" />
                <IconButton label="Remove action" onClick={() => setActions((as) => as.filter((_, j) => j !== i))} disabled={actions.length === 1}>
                  <Trash2 className="size-4" />
                </IconButton>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {a.type === 'assign_agent' && (
                  <Field label="Assign to">
                    <Select value={String(a.params.agentId ?? 'round_robin')} onChange={(e) => setParam(i, 'agentId', e.target.value)} options={[{ value: 'round_robin', label: 'Round robin among agents' }, ...agents.map((g) => ({ value: g.id, label: g.name }))]} />
                  </Field>
                )}
                {a.type === 'create_task' && (
                  <>
                    <Field label="Task title">
                      <Input value={String(a.params.title ?? '')} onChange={(e) => setParam(i, 'title', e.target.value)} />
                    </Field>
                    <Field label="Type">
                      <Select value={String(a.params.taskType ?? 'follow_up')} onChange={(e) => setParam(i, 'taskType', e.target.value)} options={options(TASK_TYPE)} />
                    </Field>
                    <Field label="Priority">
                      <Select value={String(a.params.priority ?? 'normal')} onChange={(e) => setParam(i, 'priority', e.target.value)} options={options(PRIORITY)} />
                    </Field>
                    <Field label="Due in (hours)">
                      <Input type="number" min={0} value={String(a.params.dueInHours ?? 24)} onChange={(e) => setParam(i, 'dueInHours', Number(e.target.value))} />
                    </Field>
                  </>
                )}
                {a.type === 'update_lead_status' && (
                  <Field label="New status">
                    <Select value={String(a.params.status ?? '')} onChange={(e) => setParam(i, 'status', e.target.value)} options={options(LEAD_STATUS).filter((o) => !['closed_won', 'do_not_contact'].includes(o.value))} />
                  </Field>
                )}
                {a.type === 'add_tag' && (
                  <Field label="Tag">
                    <Input value={String(a.params.tag ?? '')} onChange={(e) => setParam(i, 'tag', e.target.value)} />
                  </Field>
                )}
                {a.type === 'create_opportunity' && (
                  <Field label="Opportunity name">
                    <Input value={String(a.params.name ?? '')} onChange={(e) => setParam(i, 'name', e.target.value)} />
                  </Field>
                )}
                {a.type === 'notify' && (
                  <>
                    <Field label="Notify">
                      <Select value={String(a.params.to ?? 'lead_owner')} onChange={(e) => setParam(i, 'to', e.target.value)} options={[{ value: 'lead_owner', label: 'Lead owner' }, { value: 'managers', label: 'Managers' }, ...agents.map((g) => ({ value: g.id, label: g.name }))]} />
                    </Field>
                    <Field label="Title">
                      <Input value={String(a.params.title ?? '')} onChange={(e) => setParam(i, 'title', e.target.value)} />
                    </Field>
                    <Field label="Message" className="sm:col-span-2">
                      <Input value={String(a.params.body ?? '')} onChange={(e) => setParam(i, 'body', e.target.value)} />
                    </Field>
                  </>
                )}
                {a.type === 'record_activity' && (
                  <Field label="Note" className="sm:col-span-2">
                    <Input value={String(a.params.note ?? '')} onChange={(e) => setParam(i, 'note', e.target.value)} />
                  </Field>
                )}
                {a.type === 'sync_to_ghl' && <p className="text-xs text-muted sm:col-span-2">Queues the customer for a GoHighLevel contact sync. Nothing is sent while GoHighLevel writes are disabled.</p>}
              </div>
            </div>
          ))}
          <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} className="self-start" disabled={actions.length >= 10} onClick={() => setActions((as) => [...as, { type: 'notify', params: DEFAULT_PARAMS.notify }])}>
            Add action
          </Button>
        </fieldset>
        <FormError error={save.error} />
      </div>
    </Dialog>
  );
}

type LeadHit = { id: string; name: string };

/** Dry run against a real record: conditions are evaluated and actions are described, nothing is changed. */
function TestDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const [search, setSearch] = useState('');
  const hits = useApiQuery<Page<LeadHit>>(search.trim().length >= 2 ? `/leads${qs({ q: search.trim(), pageSize: 8 })}` : null);
  const test = useApiMutation((leadId: string) => api.post<{ conditionsMet: boolean; log: LogLine[] }>(`/workflows/${id}/test`, { leadId }), ['/workflows']);
  return (
    <Dialog open onClose={onClose} title="Test workflow" description="Evaluates the latest version against a lead. Nothing is changed and no one is notified.">
      <div className="flex flex-col gap-3">
        <Input type="search" aria-label="Find a lead" placeholder="Search a lead by customer name, phone or email" value={search} onChange={(e) => setSearch(e.target.value)} />
        {hits.data && (
          <ul className="divide-y divide-line rounded border border-line">
            {hits.data.items.map((l) => (
              <li key={l.id} className="flex items-center justify-between px-2.5 py-1.5 text-sm">
                {l.name}
                <Button size="sm" loading={test.isPending && test.variables === l.id} onClick={() => test.mutate(l.id)}>
                  Run test
                </Button>
              </li>
            ))}
            {hits.data.items.length === 0 && <li className="px-2.5 py-1.5 text-sm text-muted">No matching leads</li>}
          </ul>
        )}
        {test.data && (
          <div className="rounded border border-line bg-subtle p-2.5 text-sm">
            <p className="font-medium">{test.data.conditionsMet ? 'Conditions met — these actions would run:' : 'Conditions not met — nothing would run.'}</p>
            <RunLog log={test.data.log} />
          </div>
        )}
        <FormError error={test.error} />
      </div>
    </Dialog>
  );
}
