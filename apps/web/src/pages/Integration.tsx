import { CRM_CUSTOM_FIELD_TARGETS, PIPELINE_STAGE, type CrmCustomFieldTarget } from '@everthere/shared';
import { Copy, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { MetricGrid, Metric } from '../components/charts';
import { options, useAgents } from '../components/domain';
import { Async, Badge, Button, Checkbox, ConfirmDialog, EmptyState, Field, FormError, IconButton, Input, KeyValue, PageHeader, Panel, Select, StatusBadge, Tabs, useToast, type Tone } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery, type Page } from '../lib/api';
import { fmtDateTime, fmtRelative, humanize } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Settings = {
  pipelineId: string | null;
  stageMapping: Partial<Record<string, string>>;
  userMapping: Record<string, string>;
  customFieldMapping: Record<string, CrmCustomFieldTarget>;
  calendarId: string | null;
  outboundContacts: boolean;
  outboundOpportunities: boolean;
  autoSyncEnabled: boolean;
  autoSyncIntervalHours: number;
  syncOpportunities: boolean;
  syncCalls: boolean;
  importBatchSize: number;
};
type Connection = {
  name: string;
  locationId: string | null;
  locationName: string | null;
  locationTimezone: string | null;
  tokenConfigured: boolean;
  tokenLast4: string | null;
  status: string;
  statusDetail: { message?: string; probes?: Probe[] } | null;
  lastTestedAt: string | null;
  lastSuccessAt: string | null;
  lastSyncAt: string | null;
  settings: Settings;
};
type Probe = { scope: string; feature: string; status: 'ok' | 'missing' | 'error' | 'not_tested'; detail?: string };
type Overview = { connection: Connection | null; writesEnabled: boolean; webhookUrl: string; jobs: Record<string, number>; mappings: Record<string, number>; webhooks: Record<string, number>; syncJobs: SyncJob[] };
type SyncJob = { id: string; kind: string; status: string; stats: Record<string, number>; error: string | null; createdAt: string; startedAt?: string | null; finishedAt: string | null };
type Job = { id: string; topic: string; status: string; attempts: number; maxAttempts: number; lastError: string | null; availableAt: string; createdAt: string };
type Webhook = { id: string; eventType: string; status: string; attempts: number; error: string | null; receivedAt: string };
type GhlCustomField = { id: string; name: string; fieldKey?: string; dataType?: string };

const CUSTOM_FIELD_LABELS: Record<CrmCustomFieldTarget, string> = {
  'customer.state': 'Customer state (2-letter US)',
  'customer.timezone': 'Customer time zone (IANA)',
  'customer.preferredChannel': 'Preferred channel (phone/sms/email)',
  'customer.tags': 'Customer tags (comma-separated)',
  'customer.note': 'Customer note',
  'lead.serviceInterest': 'Lead service interest',
  'lead.problemDescription': 'Lead problem description',
};

const STATUS: Record<string, [Tone, string]> = {
  connected: ['success', 'Connected'],
  permission_missing: ['warning', 'Connected, some permissions missing'],
  pending_test: ['warning', 'Saved, not tested'],
  invalid_credentials: ['error', 'Token rejected'],
  invalid_location: ['error', 'Location not recognised'],
  rate_limited: ['warning', 'Rate limited'],
  failed: ['error', 'Test failed'],
  not_configured: ['neutral', 'Not configured'],
};
const PROBE_TONE: Record<Probe['status'], Tone> = { ok: 'success', missing: 'error', error: 'error', not_tested: 'neutral' };

export function IntegrationPage() {
  const q = useApiQuery<Overview>('/integrations/ghl', { refetchInterval: 30_000 });
  const [tab, setTab] = useState<'connection' | 'sync' | 'logs' | 'jobs' | 'webhooks'>('connection');
  return (
    <>
      <PageHeader title="GoHighLevel integration" description="GoHighLevel stays the calling platform. This connection syncs contacts, opportunities, custom fields, and calling activity; the token is encrypted on the server and never sent to the browser." />
      <Async q={q}>
        {(o) => (
          <>
            {!o.writesEnabled && (
              <div role="status" className="mb-3 rounded border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning-fg">
                Writes to GoHighLevel are disabled on this server (GHL_WRITES_ENABLED=false). Read-only synchronization runs normally; outbound changes are held in the queue until approved.
              </div>
            )}
            <Tabs
              tabs={[
                { key: 'connection', label: 'Connection' },
                { key: 'sync', label: 'Sync settings' },
                { key: 'logs', label: 'Sync logs' },
                { key: 'jobs', label: <>Job queue{(o.jobs.failed ?? 0) + (o.jobs.dead ?? 0) > 0 && <Badge tone="error" className="ml-1.5">{(o.jobs.failed ?? 0) + (o.jobs.dead ?? 0)}</Badge>}</> },
                { key: 'webhooks', label: 'Webhooks' },
              ]}
              value={tab}
              onChange={setTab}
            />
            <div className="mt-3">
              {tab === 'connection' && <ConnectionView o={o} />}
              {tab === 'sync' && <SyncView o={o} />}
              {tab === 'logs' && <SyncLogs />}
              {tab === 'jobs' && <Jobs />}
              {tab === 'webhooks' && <Webhooks url={o.webhookUrl} />}
            </div>
          </>
        )}
      </Async>
    </>
  );
}

function ConnectionView({ o }: { o: Overview }) {
  const { workspace } = useMe();
  const toast = useToast();
  const canManage = useCan('integrations.manage');
  const c = o.connection;
  const [locationId, setLocationId] = useState(c?.locationId ?? '');
  const [token, setToken] = useState('');
  const [removing, setRemoving] = useState(false);
  const [pageLimitMode, setPageLimitMode] = useState<'sample' | 'full'>('sample');
  useEffect(() => {
    setLocationId(c?.locationId ?? '');
  }, [c?.locationId]);
  const save = useApiMutation(() => api.put('/integrations/ghl', { name: 'GoHighLevel', locationId: locationId.trim(), ...(token.trim() ? { token: token.trim() } : {}) }), ['/integrations']);
  const test = useApiMutation(() => api.post<{ status: string; message: string; probes: Probe[] }>('/integrations/ghl/test'), ['/integrations', '/health']);
  const disconnect = useApiMutation(() => api.post('/integrations/ghl/disconnect'), ['/integrations', '/health']);
  const runSync = useApiMutation(
    (kind: 'contacts' | 'opportunities' | 'calls' | 'all') => api.post('/integrations/ghl/sync', { kind, ...(pageLimitMode === 'sample' ? { maxPages: 1 } : {}) }),
    ['/integrations'],
  );
  const [tone, label] = STATUS[c?.status ?? 'not_configured'] ?? ['neutral', humanize(c?.status ?? '')];
  const probes = test.data?.probes ?? c?.statusDetail?.probes ?? [];
  const connected = c?.status === 'connected' || c?.status === 'permission_missing';
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Panel title="Connection">
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2">
            <StatusBadge tone={tone}>{label}</StatusBadge>
            {c?.locationName && <span className="text-sm">{c.locationName}</span>}
          </div>
          {(test.data?.message ?? c?.statusDetail?.message) && <p className="text-sm text-muted">{test.data?.message ?? c?.statusDetail?.message}</p>}
          <KeyValue
            items={[
              ['Token', c?.tokenConfigured ? <code key="t">••••{c.tokenLast4}</code> : 'Not set'],
              ['Location time zone', c?.locationTimezone ?? '—'],
              ['Automatic sync', c?.settings.autoSyncEnabled ? `Every ${c.settings.autoSyncIntervalHours}h` : 'Off'],
              ['Last tested', c?.lastTestedAt ? fmtDateTime(c.lastTestedAt, workspace.timezone) : 'Never'],
              ['Last successful call', c?.lastSuccessAt ? fmtRelative(c.lastSuccessAt) : 'Never'],
              ['Last sync', c?.lastSyncAt ? fmtRelative(c.lastSyncAt) : 'Never'],
            ]}
          />
          {canManage && (
            <form
              className="flex flex-col gap-3 border-t border-line pt-4"
              onSubmit={(e) => {
                e.preventDefault();
                save.mutate(undefined, { onSuccess: () => {
                    setToken('');
                    toast('Saved. Run a connection test next.');
                  } });
              }}
            >
              <Field label="Location ID" required hint="Settings → Business Profile in the GoHighLevel sub-account" error={save.error?.fieldError('locationId')}>
                <Input value={locationId} onChange={(e) => setLocationId(e.target.value)} autoComplete="off" spellCheck={false} />
              </Field>
              <Field label={c?.tokenConfigured ? 'Replace Private Integration token' : 'Private Integration token'} required={!c?.tokenConfigured} hint="Leave empty to keep the current token. It is write-only and cannot be viewed again." error={save.error?.fieldError('token')}>
                <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} />
              </Field>
              <FormError error={save.error && !save.error.details.fields ? save.error : null} />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="primary" loading={save.isPending}>
                  Save
                </Button>
                <Button disabled={!c?.tokenConfigured} loading={test.isPending} onClick={() => test.mutate(undefined, { onError: (e) => toast(e.message, 'error') })}>
                  Test connection
                </Button>
                {c?.tokenConfigured && (
                  <Button variant="ghost" onClick={() => setRemoving(true)}>
                    Disconnect
                  </Button>
                )}
              </div>
            </form>
          )}
        </div>
      </Panel>
      <div className="flex flex-col gap-4">
        <Panel title="Permission check">
          {probes.length === 0 ? (
            <p className="text-sm text-muted">Run a connection test to see which GoHighLevel scopes the token can use. Write scopes are not tested, because proving them would change data.</p>
          ) : (
            <ul className="flex flex-col gap-1.5 text-sm">
              {probes.map((p) => (
                <li key={p.scope} className="flex items-start justify-between gap-2">
                  <span>
                    {p.feature} <code className="text-xs text-muted">{p.scope}</code>
                    {p.detail && <span className="block text-xs text-muted">{p.detail}</span>}
                  </span>
                  <StatusBadge tone={PROBE_TONE[p.status]}>{p.status === 'not_tested' ? 'Not tested' : p.status === 'ok' ? 'OK' : humanize(p.status)}</StatusBadge>
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel
          title="Manual synchronization"
          actions={
            canManage && (
              <Select
                aria-label="Sync scope"
                value={pageLimitMode}
                onChange={(e) => setPageLimitMode(e.target.value as 'sample' | 'full')}
                options={[
                  { value: 'sample', label: '1 page (up to 100 records)' },
                  { value: 'full', label: 'Full paginated sync' },
                ]}
                className="h-7 w-48 text-xs"
              />
            )
          }
        >
          <MetricGrid className="mb-3 grid-cols-3">
            <Metric label="Linked customers" value={o.mappings.customer ?? 0} />
            <Metric label="Linked opportunities" value={o.mappings.opportunity ?? 0} />
            <Metric label="Linked users" value={Object.keys(c?.settings.userMapping ?? {}).length} />
          </MetricGrid>
          {canManage && (
            <div className="mb-3 flex flex-wrap gap-2">
              <Button size="sm" disabled={!connected} loading={runSync.isPending && runSync.variables === 'contacts'} onClick={() => runSync.mutate('contacts', { onSuccess: () => toast('Contact sync queued'), onError: (e) => toast(e.message, 'error') })}>
                Import contacts
              </Button>
              <Button size="sm" disabled={!connected} loading={runSync.isPending && runSync.variables === 'opportunities'} onClick={() => runSync.mutate('opportunities', { onSuccess: () => toast('Opportunity sync queued'), onError: (e) => toast(e.message, 'error') })}>
                Sync opportunities
              </Button>
              <Button size="sm" disabled={!connected} loading={runSync.isPending && runSync.variables === 'calls'} onClick={() => runSync.mutate('calls', { onSuccess: () => toast('Call activity sync queued'), onError: (e) => toast(e.message, 'error') })}>
                Sync call activity
              </Button>
              <Button size="sm" variant="primary" disabled={!connected} loading={runSync.isPending && runSync.variables === 'all'} onClick={() => runSync.mutate('all', { onSuccess: () => toast('Full read-only sync queued'), onError: (e) => toast(e.message, 'error') })}>
                Sync all
              </Button>
            </div>
          )}
          {o.syncJobs.length === 0 ? (
            <p className="text-sm text-muted">No sync runs yet. Imported contacts keep GoHighLevel's DND flags and arrive without consent unless GoHighLevel records it.</p>
          ) : (
            <ul className="flex flex-col gap-1.5 text-sm">
              {o.syncJobs.slice(0, 5).map((j) => (
                <li key={j.id} className="flex justify-between gap-2">
                  <span>
                    {humanize(j.kind)} · {fmtDateTime(j.createdAt, workspace.timezone)}
                    {Object.keys(j.stats).length > 0 && (
                      <span className="block text-xs text-muted">
                        {Object.entries(j.stats)
                          .filter(([, v]) => v !== null)
                          .map(([k, v]) => `${humanize(k)} ${v}`)
                          .join(' · ')}
                      </span>
                    )}
                    {j.error && <span className="block text-xs text-error-fg">{j.error}</span>}
                  </span>
                  <Badge tone={j.status === 'succeeded' ? 'success' : j.status === 'failed' ? 'error' : 'neutral'}>{j.status}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
      <ConfirmDialog
        open={removing}
        onClose={() => setRemoving(false)}
        title="Disconnect GoHighLevel?"
        body="Removes the stored token, stops automatic and queued sync jobs, and sets the connection back to Not configured."
        confirmLabel="Disconnect"
        danger
        loading={disconnect.isPending}
        error={disconnect.error}
        onConfirm={() => disconnect.mutate(undefined, { onSuccess: () => {
              setRemoving(false);
              toast('GoHighLevel disconnected');
            } })}
      />
    </div>
  );
}

function SyncView({ o }: { o: Overview }) {
  const toast = useToast();
  const canManage = useCan('integrations.manage');
  const agents = useAgents();
  const c = o.connection;
  const connected = c?.status === 'connected' || c?.status === 'permission_missing';
  const pipelines = useApiQuery<{ pipelines: { id: string; name: string; stages: { id: string; name: string }[] }[] }>(connected && canManage ? '/integrations/ghl/pipelines' : null);
  const users = useApiQuery<{ users: { id: string; name?: string; firstName?: string; lastName?: string; email?: string }[] }>(connected && canManage ? '/integrations/ghl/users' : null);
  const calendars = useApiQuery<{ calendars: { id: string; name: string }[] }>(connected && canManage ? '/integrations/ghl/calendars' : null);
  const customFields = useApiQuery<{ customFields: GhlCustomField[] }>(connected && canManage ? '/integrations/ghl/custom-fields' : null);
  const defaultSettings: Settings = {
    pipelineId: null,
    stageMapping: {},
    userMapping: {},
    customFieldMapping: {},
    calendarId: null,
    outboundContacts: false,
    outboundOpportunities: false,
    autoSyncEnabled: false,
    autoSyncIntervalHours: 6,
    syncOpportunities: true,
    syncCalls: true,
    importBatchSize: 100,
  };
  const [s, setS] = useState<Settings>(c?.settings ?? defaultSettings);
  useEffect(() => {
    if (c?.settings) setS(c.settings);
  }, [c?.settings]);
  const save = useApiMutation(() => api.put('/integrations/ghl/settings', s), ['/integrations']);
  if (!connected) return <EmptyState title="Connect GoHighLevel first">Stage, custom field, and user mapping are read from the live GoHighLevel account after a successful connection test.</EmptyState>;
  if (!canManage) return <EmptyState title="Only integration managers can change sync settings" />;
  const pipeline = pipelines.data?.pipelines.find((p) => p.id === s.pipelineId);
  const ghlName = (u: { name?: string; firstName?: string; lastName?: string; email?: string }) => u.name ?? ([u.firstName, u.lastName].filter(Boolean).join(' ') || u.email || 'Unnamed user');
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="flex flex-col gap-4">
        <Panel title="Pipeline stage mapping">
          <Async q={pipelines}>
            {(p) => (
              <div className="flex flex-col gap-2">
                <Field label="GoHighLevel pipeline">
                  <Select value={s.pipelineId ?? ''} onChange={(e) => setS({ ...s, pipelineId: e.target.value || null, stageMapping: {} })} placeholder="Do not sync opportunities" options={p.pipelines.map((x) => ({ value: x.id, label: x.name }))} />
                </Field>
                {pipeline &&
                  options(PIPELINE_STAGE).map((st) => (
                    <div key={st.value} className="grid grid-cols-[11rem_1fr] items-center gap-2">
                      <label htmlFor={`stage-${st.value}`} className="text-sm">
                        {st.label}
                      </label>
                      <Select
                        id={`stage-${st.value}`}
                        value={s.stageMapping[st.value] ?? ''}
                        onChange={(e) => setS({ ...s, stageMapping: { ...s.stageMapping, [st.value]: e.target.value || undefined } })}
                        placeholder="Not mapped"
                        options={pipeline.stages.map((x) => ({ value: x.id, label: x.name }))}
                      />
                    </div>
                  ))}
              </div>
            )}
          </Async>
        </Panel>
        <Panel title="Custom field mapping">
          <Async q={customFields}>
            {(cf) =>
              cf.customFields.length === 0 ? (
                <p className="text-sm text-muted">No contact custom fields found in this GoHighLevel location.</p>
              ) : (
                <div className="flex flex-col gap-2">
                  {cf.customFields.map((f) => (
                    <div key={f.id} className="grid grid-cols-[11rem_1fr] items-center gap-2">
                      <label htmlFor={`cf-${f.id}`} className="truncate text-sm" title={f.fieldKey ?? f.name}>
                        {f.name}
                      </label>
                      <Select
                        id={`cf-${f.id}`}
                        value={s.customFieldMapping[f.id] ?? ''}
                        onChange={(e) => {
                          const { [f.id]: _drop, ...rest } = s.customFieldMapping;
                          setS({ ...s, customFieldMapping: e.target.value ? { ...rest, [f.id]: e.target.value as CrmCustomFieldTarget } : rest });
                        }}
                        placeholder="Do not map"
                        options={CRM_CUSTOM_FIELD_TARGETS.map((t) => ({ value: t, label: CUSTOM_FIELD_LABELS[t] }))}
                      />
                    </div>
                  ))}
                </div>
              )
            }
          </Async>
        </Panel>
      </div>
      <div className="flex flex-col gap-4">
        <Panel title="Team member mapping">
          <Async q={users}>
            {(u) => (
              <div className="flex flex-col gap-2">
                {agents.map((a) => (
                  <div key={a.id} className="grid grid-cols-[11rem_1fr] items-center gap-2">
                    <label htmlFor={`user-${a.id}`} className="truncate text-sm">
                      {a.name}
                    </label>
                    <Select
                      id={`user-${a.id}`}
                      value={s.userMapping[a.id] ?? ''}
                      onChange={(e) => {
                        const { [a.id]: _drop, ...rest } = s.userMapping;
                        setS({ ...s, userMapping: e.target.value ? { ...rest, [a.id]: e.target.value } : rest });
                      }}
                      placeholder="Not linked"
                      options={u.users.map((x) => ({ value: x.id, label: ghlName(x) }))}
                    />
                  </div>
                ))}
              </div>
            )}
          </Async>
        </Panel>
        <Panel title="Automatic and outbound sync">
          <div className="flex flex-col gap-3">
            <Field label="Appointment calendar">
              <Select value={s.calendarId ?? ''} onChange={(e) => setS({ ...s, calendarId: e.target.value || null })} placeholder="None" options={(calendars.data?.calendars ?? []).map((x) => ({ value: x.id, label: x.name }))} />
            </Field>
            <Checkbox label="Enable automatic background synchronization" checked={s.autoSyncEnabled} onChange={(v) => setS({ ...s, autoSyncEnabled: v })} />
            {s.autoSyncEnabled && (
              <Field label="Automatic sync interval">
                <Select
                  value={String(s.autoSyncIntervalHours)}
                  onChange={(e) => setS({ ...s, autoSyncIntervalHours: Number(e.target.value) })}
                  options={[
                    { value: '1', label: 'Every 1 hour' },
                    { value: '6', label: 'Every 6 hours' },
                    { value: '12', label: 'Every 12 hours' },
                    { value: '24', label: 'Every 24 hours' },
                  ]}
                />
              </Field>
            )}
            <Checkbox label="Include opportunities in automatic & full sync" checked={s.syncOpportunities} onChange={(v) => setS({ ...s, syncOpportunities: v })} />
            <Checkbox label="Include calling activity in automatic & full sync" checked={s.syncCalls} onChange={(v) => setS({ ...s, syncCalls: v })} />
            <div className="border-t border-line pt-3 flex flex-col gap-2">
              <Checkbox label="Push contact changes and do-not-contact flags to GoHighLevel" checked={s.outboundContacts} onChange={(v) => setS({ ...s, outboundContacts: v })} />
              <Checkbox label="Push opportunity stage changes to GoHighLevel" checked={s.outboundOpportunities} onChange={(v) => setS({ ...s, outboundOpportunities: v })} />
              <p className="text-xs text-muted">Inbound webhooks are always processed. Outbound pushes stay held until GHL_WRITES_ENABLED=true and administrator approval. Opt-outs are pushed whenever writes are enabled.</p>
            </div>
          </div>
        </Panel>
        <FormError error={save.error} />
        <Button variant="primary" className="self-start" loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: () => toast('Sync settings saved') })}>
          Save sync settings
        </Button>
      </div>
    </div>
  );
}

function SyncLogs() {
  const { workspace } = useMe();
  const toast = useToast();
  const canManage = useCan('integrations.manage');
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const q = useApiQuery<Page<SyncJob>>(`/integrations/ghl/sync-jobs${qs({ kind, status, page })}`, { refetchInterval: 10_000 });
  const cancel = useApiMutation((id: string) => api.post(`/integrations/sync-jobs/${id}/cancel`), ['/integrations']);
  return (
    <Panel
      title="Synchronization logs"
      bodyClass="p-0"
      actions={
        <div className="flex gap-2">
          <Select
            aria-label="Sync kind"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
              setPage(1);
            }}
            placeholder="All types"
            options={[
              { value: 'contact_import', label: 'Contact import' },
              { value: 'opportunity_import', label: 'Opportunity sync' },
              { value: 'call_import', label: 'Call activity sync' },
              { value: 'reconcile', label: 'Automatic reconcile' },
            ]}
            className="h-7 w-40 text-xs"
          />
          <Select
            aria-label="Sync status"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
            placeholder="All statuses"
            options={['queued', 'running', 'succeeded', 'failed', 'cancelled'].map((v) => ({ value: v, label: humanize(v) }))}
            className="h-7 w-32 text-xs"
          />
        </div>
      }
    >
      <Async q={q}>
        {(p) =>
          p.items.length === 0 ? (
            <EmptyState title="No synchronization runs recorded yet" />
          ) : (
            <>
              <ul className="divide-y divide-line">
                {p.items.map((j) => (
                  <li key={j.id} className="flex flex-wrap items-start gap-3 px-3 py-2 text-sm">
                    <span className="min-w-0 flex-1">
                      <span className="font-medium">{humanize(j.kind)}</span>
                      <span className="ml-2 text-xs text-muted">
                        started {fmtDateTime(j.startedAt ?? j.createdAt, workspace.timezone)}
                        {j.finishedAt ? ` · finished ${fmtDateTime(j.finishedAt, workspace.timezone)}` : ''}
                      </span>
                      {Object.keys(j.stats).length > 0 && (
                        <span className="block text-xs text-muted">
                          {Object.entries(j.stats)
                            .filter(([, v]) => v !== null)
                            .map(([k, v]) => `${humanize(k)}: ${v}`)
                            .join(' · ')}
                        </span>
                      )}
                      {j.error && <span className="block text-xs break-words text-error-fg">{j.error}</span>}
                    </span>
                    <Badge tone={j.status === 'succeeded' ? 'success' : j.status === 'failed' ? 'error' : j.status === 'running' ? 'warning' : 'neutral'}>{j.status}</Badge>
                    {canManage && ['queued', 'running'].includes(j.status) && (
                      <Button size="sm" variant="ghost" loading={cancel.isPending && cancel.variables === j.id} onClick={() => cancel.mutate(j.id, { onSuccess: () => toast('Sync cancelled'), onError: (e) => toast(e.message, 'error') })}>
                        Cancel
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
              {p.total > p.pageSize && (
                <div className="flex items-center justify-end gap-2 border-t border-line px-3 py-2 text-xs text-muted">
                  Page {page} of {Math.ceil(p.total / p.pageSize)}
                  <Button size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>
                    Previous
                  </Button>
                  <Button size="sm" disabled={page * p.pageSize >= p.total} onClick={() => setPage(page + 1)}>
                    Next
                  </Button>
                </div>
              )}
            </>
          )
        }
      </Async>
    </Panel>
  );
}

function Jobs() {
  const { workspace } = useMe();
  const toast = useToast();
  const canManage = useCan('integrations.manage');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const q = useApiQuery<Page<Job>>(`/jobs${qs({ status, page })}`, { refetchInterval: 15_000 });
  const retry = useApiMutation((id: string) => api.post(`/jobs/${id}/retry`), ['/jobs', '/integrations']);
  return (
    <Panel
      title="Background jobs"
      bodyClass="p-0"
      actions={
        <Select
          aria-label="Job status"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
          placeholder="All not finished"
          options={['pending', 'processing', 'held', 'failed', 'dead', 'done'].map((v) => ({ value: v, label: v === 'dead' ? 'Dead-lettered' : humanize(v) }))}
          className="h-7 w-44 text-xs"
        />
      }
    >
      <Async q={q}>
        {(p) =>
          p.items.length === 0 ? (
            <EmptyState title="Queue is clear" />
          ) : (
            <>
              <ul className="divide-y divide-line">
                {p.items.map((j) => (
                  <li key={j.id} className="flex flex-wrap items-start gap-3 px-3 py-2 text-sm">
                    <span className="min-w-0 flex-1">
                      <code className="text-xs">{j.topic}</code>
                      <span className="ml-2 text-xs text-muted">
                        attempt {j.attempts}/{j.maxAttempts} · {fmtDateTime(j.createdAt, workspace.timezone)}
                      </span>
                      {j.lastError && <span className="block text-xs break-words text-error-fg">{j.lastError}</span>}
                    </span>
                    <Badge tone={j.status === 'failed' || j.status === 'dead' ? 'error' : j.status === 'held' ? 'warning' : 'neutral'}>{j.status === 'dead' ? 'dead-lettered' : j.status}</Badge>
                    {canManage && ['failed', 'dead', 'held'].includes(j.status) && (
                      <Button size="sm" loading={retry.isPending && retry.variables === j.id} onClick={() => retry.mutate(j.id, { onSuccess: () => toast('Job re-queued'), onError: (e) => toast(e.message, 'error') })}>
                        Retry
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
              {p.total > p.pageSize && (
                <div className="flex items-center justify-end gap-2 border-t border-line px-3 py-2 text-xs text-muted">
                  Page {page} of {Math.ceil(p.total / p.pageSize)}
                  <Button size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>
                    Previous
                  </Button>
                  <Button size="sm" disabled={page * p.pageSize >= p.total} onClick={() => setPage(page + 1)}>
                    Next
                  </Button>
                </div>
              )}
            </>
          )
        }
      </Async>
    </Panel>
  );
}

function Webhooks({ url }: { url: string }) {
  const { workspace } = useMe();
  const toast = useToast();
  const canManage = useCan('integrations.manage');
  const q = useApiQuery<Webhook[]>('/integrations/ghl/webhooks', { refetchInterval: 30_000 });
  const reprocess = useApiMutation((id: string) => api.post(`/integrations/ghl/webhooks/${id}/reprocess`), ['/integrations']);
  return (
    <div className="flex flex-col gap-4">
      <Panel title="Webhook endpoint">
        <p className="mb-2 text-sm text-muted">Point the GoHighLevel app's webhook at this URL. Deliveries are accepted only with a valid GoHighLevel signature; duplicates are stored once.</p>
        <div className="flex items-center gap-1">
          <code className="min-w-0 flex-1 rounded border border-line bg-subtle px-2 py-1 text-xs break-all">{url}</code>
          <IconButton label="Copy webhook URL" onClick={() => navigator.clipboard.writeText(url).then(() => toast('Copied'), () => toast('Copy failed; select the text instead', 'error'))}>
            <Copy className="size-3.5" />
          </IconButton>
        </div>
      </Panel>
      <Panel title="Recent deliveries" bodyClass="p-0">
        <Async q={q}>
          {(items) =>
            items.length === 0 ? (
              <EmptyState title="No webhook deliveries received yet" />
            ) : (
              <ul className="divide-y divide-line">
                {items.map((w) => (
                  <li key={w.id} className="flex flex-wrap items-start gap-3 px-3 py-2 text-sm">
                    <span className="min-w-0 flex-1">
                      <code className="text-xs">{w.eventType}</code>
                      <span className="ml-2 text-xs text-muted">{fmtDateTime(w.receivedAt, workspace.timezone)}</span>
                      {w.error && <span className="block text-xs text-error-fg">{w.error}</span>}
                    </span>
                    <Badge tone={w.status === 'processed' ? 'success' : w.status === 'failed' ? 'error' : 'neutral'}>{w.status}</Badge>
                    {canManage && w.status === 'failed' && (
                      <Button size="sm" icon={<RefreshCw className="size-3.5" />} loading={reprocess.isPending && reprocess.variables === w.id} onClick={() => reprocess.mutate(w.id, { onSuccess: () => toast('Queued for reprocessing'), onError: (e) => toast(e.message, 'error') })}>
                        Reprocess
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )
          }
        </Async>
      </Panel>
    </div>
  );
}
