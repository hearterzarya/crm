import { SERVICE_CATEGORY, SUPPRESSION_REASON, type Permission } from '@everthere/shared';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { MetricGrid, Metric } from '../components/charts';
import { DataTable, useListState, type Column } from '../components/DataTable';
import { labelOf, options } from '../components/domain';
import { FormDialog } from '../components/FormDialog';
import { Async, Badge, Button, Checkbox, EmptyState, Field, FormError, Input, KeyValue, PageHeader, Panel, Select, StatusBadge, Tabs, useToast } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery, type Page } from '../lib/api';
import { fmtDateTime, fmtRelative, humanize } from '../lib/format';
import { useMe } from '../lib/session';

type Business = { businessName: string; timezone: string; callingHours: { start: string; end: string; days: number[] }; offeredServices: string[]; serviceStates: string[]; automationPaused: boolean; revenueRecognition: 'cash' | 'net_of_refunds' };
type Rules = { rules: Record<'voluntaryRequest' | 'serviceMatch' | 'callbackRequested' | 'contactValidated' | 'appointmentBooked' | 'specificServiceInterest', number>; bands: { high: number; medium: number; low: number } };
type Scoring = { active: { version: number; rules: Rules }; history: { id: string; version: number; isActive: boolean; createdAt: string }[] };
type Suppression = { id: string; scope: 'customer' | 'phone' | 'email'; value: string | null; customer: { id: string; firstName: string; lastName: string } | null; reason: string; source: string; note: string; createdAt: string; liftedAt: string | null; liftReason: string | null };
type Conflict = { id: string; entityType: string; remoteId: string | null; candidateIds: string[]; reason: string; createdAt: string };
type Health = {
  api: { status: string; uptimeSec: number; version: string };
  database: { status: string; latencyMs: number };
  workers: { id: string; lastBeatAt: string; healthy: boolean }[];
  queue: Record<string, number> & { oldestPendingSec: number };
  webhookFailures: number;
  ghl: { status: string; lastSuccessAt?: string | null; lastSyncAt?: string | null };
  lastBackup: { at?: string; file?: string } | null;
};

const TABS: { key: string; label: string; any: Permission[] }[] = [
  { key: 'business', label: 'Business', any: ['settings.manage'] },
  { key: 'scoring', label: 'Lead scoring', any: ['settings.manage', 'leads.view_all'] },
  { key: 'suppressions', label: 'Do-not-contact list', any: ['suppression.add', 'suppression.lift'] },
  { key: 'conflicts', label: 'Sync conflicts', any: ['leads.view_all', 'integrations.manage'] },
  { key: 'health', label: 'System health', any: ['integrations.view', 'settings.manage'] },
  { key: 'account', label: 'My account', any: [] },
];
const US_ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function SettingsPage() {
  const me = useMe();
  const [sp, setSp] = useSearchParams();
  const tabs = TABS.filter((t) => !t.any.length || t.any.some((p) => me.permissions.includes(p)));
  const tab = tabs.find((t) => t.key === sp.get('tab'))?.key ?? tabs[0]!.key;
  return (
    <>
      <PageHeader title="System settings" description="Changes here are recorded in the audit log." />
      <Tabs tabs={tabs.map((t) => ({ key: t.key, label: t.label }))} value={tab} onChange={(k) => setSp({ tab: k }, { replace: true })} />
      <div className="mt-3">
        {tab === 'business' && <BusinessView />}
        {tab === 'scoring' && <ScoringView />}
        {tab === 'suppressions' && <Suppressions />}
        {tab === 'conflicts' && <Conflicts />}
        {tab === 'health' && <HealthView />}
        {tab === 'account' && <Account />}
      </div>
    </>
  );
}

function BusinessView() {
  const q = useApiQuery<Business>('/settings/business');
  return <Async q={q}>{(b) => <BusinessForm initial={b} />}</Async>;
}

function BusinessForm({ initial }: { initial: Business }) {
  const toast = useToast();
  const [b, setB] = useState(initial);
  const [states, setStates] = useState(initial.serviceStates.join(', '));
  const save = useApiMutation(
    () => api.put('/settings/business', { ...b, serviceStates: states.split(/[\s,]+/).map((s) => s.trim().toUpperCase()).filter(Boolean) }),
    ['/settings', '/auth/me', '/dashboard'],
  );
  return (
    <form
      className="grid gap-4 lg:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined, { onSuccess: () => toast('Settings saved') });
      }}
    >
      <Panel title="Business">
        <div className="flex flex-col gap-3">
          <Field label="Business name" required>
            <Input value={b.businessName} onChange={(e) => setB({ ...b, businessName: e.target.value })} />
          </Field>
          <Field label="Business time zone" hint="Used for dashboards, reports and date filters">
            <Select value={b.timezone} onChange={(e) => setB({ ...b, timezone: e.target.value })} options={[...new Set([b.timezone, ...US_ZONES])].map((z) => ({ value: z, label: z.replace('_', ' ') }))} />
          </Field>
          <Field label="Revenue recognition">
            <Select value={b.revenueRecognition} onChange={(e) => setB({ ...b, revenueRecognition: e.target.value as Business['revenueRecognition'] })} options={[{ value: 'net_of_refunds', label: 'Net of refunds and chargebacks' }, { value: 'cash', label: 'Cash collected (gross)' }]} />
          </Field>
          <Checkbox label="Pause all automation workflows" checked={b.automationPaused} onChange={(v) => setB({ ...b, automationPaused: v })} />
        </div>
      </Panel>
      <Panel title="Calling hours">
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted">Calls are only offered inside these hours in the customer's own time zone. They support your compliance process; they do not by themselves guarantee legal compliance.</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="From">
              <Input type="time" value={b.callingHours.start} onChange={(e) => setB({ ...b, callingHours: { ...b.callingHours, start: e.target.value } })} />
            </Field>
            <Field label="Until">
              <Input type="time" value={b.callingHours.end} onChange={(e) => setB({ ...b, callingHours: { ...b.callingHours, end: e.target.value } })} />
            </Field>
          </div>
          <fieldset>
            <legend className="mb-1 text-xs font-medium">Days</legend>
            <div className="flex flex-wrap gap-3">
              {DAYS.map((d, i) => (
                <Checkbox key={d} label={d} checked={b.callingHours.days.includes(i)} onChange={(on) => setB({ ...b, callingHours: { ...b.callingHours, days: on ? [...b.callingHours.days, i].sort() : b.callingHours.days.filter((x) => x !== i) } })} />
              ))}
            </div>
          </fieldset>
          <Field label="States served" hint="Two-letter codes, comma-separated. Leave empty to serve every state.">
            <Input value={states} onChange={(e) => setStates(e.target.value)} />
          </Field>
        </div>
      </Panel>
      <Panel title="Services offered" className="lg:col-span-2">
        <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
          {options(SERVICE_CATEGORY).map((o) => (
            <Checkbox key={o.value} label={o.label} checked={b.offeredServices.includes(o.value)} onChange={(on) => setB({ ...b, offeredServices: on ? [...b.offeredServices, o.value] : b.offeredServices.filter((x) => x !== o.value) })} />
          ))}
        </div>
      </Panel>
      <div className="flex flex-col gap-2 lg:col-span-2">
        <FormError error={save.error} />
        <Button type="submit" variant="primary" loading={save.isPending} className="self-start">
          Save settings
        </Button>
      </div>
    </form>
  );
}

const RULE_LABELS: Record<keyof Rules['rules'], string> = {
  voluntaryRequest: 'Customer contacted us themselves',
  serviceMatch: 'Requested service is one we offer',
  callbackRequested: 'Customer asked for a callback',
  contactValidated: 'Contact details verified',
  appointmentBooked: 'Appointment booked',
  specificServiceInterest: 'Described a specific problem or service',
};

function ScoringView() {
  const me = useMe();
  const q = useApiQuery<Scoring>('/settings/scoring');
  return <Async q={q}>{(s) => <ScoringForm key={s.active.version} s={s} canEdit={me.permissions.includes('settings.manage')} />}</Async>;
}

function ScoringForm({ s, canEdit }: { s: Scoring; canEdit: boolean }) {
  const { workspace } = useMe();
  const toast = useToast();
  const [r, setR] = useState<Rules>(s.active.rules);
  const [recalculate, setRecalculate] = useState(false);
  const total = Object.values(r.rules).reduce((a, n) => a + n, 0);
  const save = useApiMutation(() => api.put<{ version: number }>('/settings/scoring', { ...r, recalculate }), ['/settings', '/leads']);
  const num = (v: string) => Math.max(0, Math.min(100, Number(v) || 0));
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_18rem]">
      <Panel title={`Rules · version ${s.active.version}`}>
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted">Scores only use what the customer did and asked for. Age, retirement status, technical experience and any perceived vulnerability are never inputs.</p>
          {(Object.keys(RULE_LABELS) as (keyof Rules['rules'])[]).map((k) => (
            <div key={k} className="grid grid-cols-[1fr_5rem] items-center gap-3">
              <label htmlFor={`rule-${k}`} className="text-sm">
                {RULE_LABELS[k]}
              </label>
              <Input id={`rule-${k}`} type="number" min={0} max={100} value={r.rules[k]} disabled={!canEdit} onChange={(e) => setR({ ...r, rules: { ...r.rules, [k]: num(e.target.value) } })} className="text-right num" />
            </div>
          ))}
          <p className={total > 100 ? 'text-sm text-error-fg' : 'text-sm text-muted'}>Total {total} of 100 points</p>
          <fieldset className="grid grid-cols-3 gap-3">
            <legend className="mb-1 text-xs font-medium">Bands (minimum score)</legend>
            {(['high', 'medium', 'low'] as const).map((band) => (
              <Field key={band} label={band === 'low' ? 'Further qualification' : humanize(band)}>
                <Input type="number" min={0} max={100} value={r.bands[band]} disabled={!canEdit} onChange={(e) => setR({ ...r, bands: { ...r.bands, [band]: num(e.target.value) } })} className="text-right num" />
              </Field>
            ))}
          </fieldset>
          {canEdit && (
            <>
              <Checkbox label="Recalculate existing lead scores with the new version" checked={recalculate} onChange={setRecalculate} />
              <FormError error={save.error} />
              <Button variant="primary" className="self-start" disabled={total > 100} loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: (v) => toast(`Saved as version ${v.version}`) })}>
                Save as new version
              </Button>
            </>
          )}
        </div>
      </Panel>
      <Panel title="Version history">
        <ul className="flex flex-col gap-1 text-sm">
          {s.history.map((h) => (
            <li key={h.id} className="flex justify-between gap-2">
              <span>
                Version {h.version}
                {h.isActive && (
                  <Badge tone="success" className="ml-2">
                    Active
                  </Badge>
                )}
              </span>
              <span className="text-xs text-muted">{fmtDateTime(h.createdAt, workspace.timezone)}</span>
            </li>
          ))}
          {s.history.length === 0 && <li className="text-muted">Using the built-in default rules</li>}
        </ul>
      </Panel>
    </div>
  );
}

function Suppressions() {
  const me = useMe();
  const toast = useToast();
  const list = useListState({ active: 'true' });
  const q = useApiQuery<Page<Suppression>>(`/suppressions${qs({ active: list.get('active'), page: list.page })}`);
  const [adding, setAdding] = useState(false);
  const [lifting, setLifting] = useState<Suppression | null>(null);
  const canAdd = me.permissions.includes('suppression.add');
  const canLift = me.permissions.includes('suppression.lift');
  const columns: Column<Suppression>[] = [
    { key: 'scope', header: 'Applies to', render: (s) => (s.scope === 'customer' ? 'Whole customer' : s.scope === 'phone' ? 'Phone number' : 'Email address') },
    {
      key: 'who',
      header: 'Customer or value',
      render: (s) =>
        s.customer ? (
          <Link to={`/customers/${s.customer.id}`} className="hover:underline">
            {s.customer.firstName} {s.customer.lastName}
          </Link>
        ) : (
          <span className="num">{s.value ?? '—'}</span>
        ),
    },
    { key: 'reason', header: 'Reason', render: (s) => labelOf(SUPPRESSION_REASON, s.reason) },
    { key: 'source', header: 'Source', render: (s) => humanize(s.source) },
    { key: 'added', header: 'Added', render: (s) => <span title={fmtDateTime(s.createdAt, me.workspace.timezone)}>{fmtRelative(s.createdAt)}</span> },
    {
      key: 'lift',
      header: '',
      align: 'right',
      render: (s) =>
        s.liftedAt ? (
          <span className="text-xs text-muted">Lifted: {s.liftReason}</span>
        ) : (
          canLift && (
            <Button size="sm" variant="ghost" onClick={() => setLifting(s)}>
              Lift
            </Button>
          )
        ),
    },
  ];
  return (
    <>
      <div className="mb-3 flex flex-wrap justify-between gap-2">
        <Select aria-label="Show" value={list.get('active')} onChange={(e) => list.set({ active: e.target.value })} options={[{ value: 'true', label: 'Active restrictions' }, { value: 'false', label: 'Lifted restrictions' }]} className="w-48" />
        {canAdd && (
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
            Add restriction
          </Button>
        )}
      </div>
      <DataTable
        label="Do-not-contact list"
        storageKey="suppressions"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        onPage={(p) => list.set({ page: String(p) }, false)}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={<EmptyState title={list.get('active') === 'true' ? 'No active restrictions' : 'No lifted restrictions'} />}
      />
      <FormDialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Add do-not-contact restriction"
        description="A number or email that belongs to a customer opts out that whole customer, cancels open callbacks and is pushed to GoHighLevel as DND when contact sync is on."
        fields={[
          { name: 'scope', label: 'Applies to', type: 'select', required: true, options: [{ value: 'phone', label: 'Phone number' }, { value: 'email', label: 'Email address' }, { value: 'customer', label: 'A customer' }] },
          { name: 'value', label: 'Phone or email', required: true, when: (v) => v.scope !== 'customer' },
          { name: 'customerId', label: 'Customer', type: 'customer', required: true, when: (v) => v.scope === 'customer', wide: true },
          { name: 'reason', label: 'Reason', type: 'select', required: true, options: options(SUPPRESSION_REASON).filter((o) => o.value !== 'ghl_dnd') },
          { name: 'note', label: 'Note', type: 'textarea', wide: true },
        ]}
        initial={{ scope: 'phone', reason: 'dnc_request' }}
        submit={(b) => api.post('/suppressions', b)}
        invalidates={['/suppressions', '/customers', '/leads', '/calls/queue']}
        onDone={() => toast('Restriction added')}
      />
      {lifting && (
        <FormDialog
          open
          onClose={() => setLifting(null)}
          title="Lift restriction"
          description="Only lift a restriction when the customer has clearly asked to be contacted again. Lifting does not record new consent."
          fields={[{ name: 'reason', label: 'Why this can be lifted', type: 'textarea', required: true, wide: true, hint: 'At least 10 characters, e.g. who asked, when and how' }]}
          submit={(b) => api.post(`/suppressions/${lifting.id}/lift`, b)}
          submitLabel="Lift restriction"
          invalidates={['/suppressions', '/customers', '/leads']}
          onDone={() => toast('Restriction lifted')}
        />
      )}
    </>
  );
}

function Conflicts() {
  const { workspace } = useMe();
  const toast = useToast();
  const q = useApiQuery<Conflict[]>('/conflicts');
  const [resolving, setResolving] = useState<Conflict | null>(null);
  return (
    <Panel title="Open sync conflicts" bodyClass="p-0">
      <Async q={q}>
        {(items) =>
          items.length === 0 ? (
            <EmptyState title="No open conflicts">Conflicts appear when a GoHighLevel contact matches more than one customer here, so nothing is merged automatically.</EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {items.map((c) => (
                <li key={c.id} className="flex flex-wrap items-start gap-3 px-3 py-2.5 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{c.reason}</p>
                    <p className="text-xs text-muted">
                      {humanize(c.entityType)} {c.remoteId && <code>{c.remoteId}</code>} · {fmtDateTime(c.createdAt, workspace.timezone)}
                    </p>
                    {c.candidateIds.length > 0 && (
                      <p className="mt-1 flex flex-wrap gap-2 text-xs">
                        Possible matches:
                        {c.candidateIds.map((id, i) => (
                          <Link key={id} to={`/customers/${id}`} className="text-primary hover:underline">
                            Customer {i + 1}
                          </Link>
                        ))}
                      </p>
                    )}
                  </div>
                  <Button size="sm" onClick={() => setResolving(c)}>
                    Resolve
                  </Button>
                </li>
              ))}
            </ul>
          )
        }
      </Async>
      {resolving && (
        <FormDialog
          open
          onClose={() => setResolving(null)}
          title="Resolve conflict"
          description="Fix the records first (for example, correct a phone number on the right customer), then record what you did."
          fields={[
            { name: 'resolution', label: 'What was done', type: 'textarea', required: true, wide: true },
            { name: 'dismiss', label: 'Dismiss without changes', type: 'checkbox' },
          ]}
          submit={(b) => api.post(`/conflicts/${resolving.id}/resolve`, b)}
          invalidates={['/conflicts']}
          onDone={() => toast('Conflict closed')}
        />
      )}
    </Panel>
  );
}

function HealthView() {
  const { workspace } = useMe();
  const q = useApiQuery<Health>('/health/details', { refetchInterval: 30_000 });
  return (
    <Async q={q}>
      {(h) => {
        const workerOk = h.workers.some((w) => w.healthy);
        return (
          <div className="flex flex-col gap-4">
            <MetricGrid className="grid-cols-2 md:grid-cols-4">
              <Metric label="Database latency" value={`${h.database.latencyMs} ms`} />
              <Metric label="Background worker" value={workerOk ? 'Running' : 'Not running'} tone={workerOk ? undefined : 'error'} hint={h.workers[0] ? `last seen ${fmtRelative(h.workers[0].lastBeatAt)}` : 'never seen'} />
              <Metric label="Jobs waiting" value={h.queue.pending ?? 0} hint={h.queue.oldestPendingSec ? `oldest ${Math.round(h.queue.oldestPendingSec / 60)} min` : undefined} tone={h.queue.oldestPendingSec > 900 ? 'warning' : undefined} />
              <Metric label="Failed or dead jobs" value={(h.queue.failed ?? 0) + (h.queue.dead ?? 0)} tone={(h.queue.failed ?? 0) + (h.queue.dead ?? 0) ? 'error' : undefined} />
            </MetricGrid>
            <Panel title="Details">
              <KeyValue
                items={[
                  ['API version', <code key="v">{h.api.version}</code>],
                  ['API uptime', `${Math.floor(h.api.uptimeSec / 3600)} h ${Math.floor((h.api.uptimeSec % 3600) / 60)} min`],
                  ['Held jobs', `${h.queue.held ?? 0} (waiting for GoHighLevel to be configured or writes to be enabled)`],
                  ['Failed webhooks', h.webhookFailures],
                  ['GoHighLevel', <StatusBadge key="g" tone={h.ghl.status === 'connected' ? 'success' : h.ghl.status === 'not_configured' ? 'neutral' : 'warning'}>{humanize(h.ghl.status)}</StatusBadge>],
                  ['Last backup', h.lastBackup?.at ? fmtDateTime(h.lastBackup.at, workspace.timezone) : 'No backup recorded'],
                ]}
              />
            </Panel>
          </div>
        );
      }}
    </Async>
  );
}

function Account() {
  const me = useMe();
  const toast = useToast();
  const [f, setF] = useState({ current: '', next: '', confirm: '' });
  const change = useApiMutation(() => api.post('/auth/password', { current: f.current, next: f.next }), []);
  const mismatch = f.confirm.length > 0 && f.next !== f.confirm;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Panel title="Profile">
        <KeyValue
          items={[
            ['Name', me.name],
            ['Email', me.email],
            ['Roles', me.roles.map(humanize).join(', ')],
            ['Two-factor', me.mfa.enabled ? <StatusBadge key="m" tone="success">On</StatusBadge> : <StatusBadge key="m" tone="warning">Not set up</StatusBadge>],
          ]}
        />
      </Panel>
      <Panel title="Change password">
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (mismatch) return;
            change.mutate(undefined, { onSuccess: () => {
                setF({ current: '', next: '', confirm: '' });
                toast('Password changed; other sessions were signed out');
              } });
          }}
        >
          <Field label="Current password" required error={change.error?.fieldError('current')}>
            <Input type="password" autoComplete="current-password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} />
          </Field>
          <Field label="New password" required hint="At least 12 characters" error={change.error?.fieldError('next')}>
            <Input type="password" autoComplete="new-password" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} />
          </Field>
          <Field label="Repeat new password" required error={mismatch ? 'The passwords do not match' : undefined}>
            <Input type="password" autoComplete="new-password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} />
          </Field>
          <FormError error={change.error && !change.error.details.fields ? change.error : null} />
          <Button type="submit" variant="primary" className="self-start" disabled={!f.current || !f.next || mismatch} loading={change.isPending}>
            Change password
          </Button>
        </form>
      </Panel>
    </div>
  );
}
