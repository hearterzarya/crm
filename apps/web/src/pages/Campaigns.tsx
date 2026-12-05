import { ACCESS_METHOD, formatMoney, REVIEW_STATUS, SERVICE_CATEGORY, SOURCE_KIND } from '@everthere/shared';
import { Copy, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { DataTable, useListState, type Column } from '../components/DataTable';
import { Gate, labelOf, options } from '../components/domain';
import { FormDialog } from '../components/FormDialog';
import { Async, Badge, Button, Checkbox, ConfirmDialog, Dialog, EmptyState, Field, FormError, IconButton, Input, PageHeader, Panel, Select, StatusBadge, Tabs, Textarea, useToast } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery, type Page } from '../lib/api';
import { fmtDate, fmtDateTime } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Source = {
  id: string;
  name: string;
  kind: string;
  officialUrl: string | null;
  accessMethod: string;
  authorizationStatus: string;
  termsReviewStatus: string;
  permittedFields: string[];
  serviceCategories: string[];
  notes: string;
  ready: boolean;
  ingestEnabled: boolean;
  leads30d: number;
  lastSyncAt: string | null;
  lastError: string | null;
};
type Campaign = { id: string; name: string; sourceId: string | null; source: { name: string } | null; externalId: string | null; channel: string; startsOn: string | null; endsOn: string | null; active: boolean; _count: { leads: number }; spendMinor: number };
type Spend = { id: string; campaignId: string; campaign: { name: string }; spentOn: string; amountMinor: number; note: string };

export function CampaignsPage() {
  const [tab, setTab] = useState<'sources' | 'campaigns' | 'spend'>('sources');
  return (
    <>
      <PageHeader title="Campaigns and lead sources" description="Every source must pass an authorization and terms review before it can deliver inquiries. Spend feeds customer acquisition cost." />
      <Tabs tabs={[{ key: 'sources', label: 'Lead sources' }, { key: 'campaigns', label: 'Campaigns' }, { key: 'spend', label: 'Acquisition spend' }]} value={tab} onChange={setTab} />
      <div className="mt-3">{tab === 'sources' ? <Sources /> : tab === 'campaigns' ? <Campaigns /> : <SpendList />}</div>
    </>
  );
}

const reviewTone = (s: string) => (s === 'approved' ? 'success' : s === 'rejected' ? 'error' : 'warning');

function Sources() {
  const { workspace } = useMe();
  const q = useApiQuery<Source[]>('/sources');
  const [editing, setEditing] = useState<Source | 'new' | null>(null);
  const [secretFor, setSecretFor] = useState<Source | null>(null);
  const canEdit = useCan('campaigns.edit');
  const canIntegrate = useCan('integrations.manage');
  return (
    <Panel
      title="Lead sources"
      bodyClass="p-0"
      actions={
        <Gate any={['campaigns.edit']}>
          <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => setEditing('new')}>
            Add source
          </Button>
        </Gate>
      }
    >
      <Async q={q}>
        {(sources) =>
          sources.length === 0 ? (
            <EmptyState title="No sources yet">Add the website form, callback widget or referral program that customers use to reach you.</EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {sources.map((s) => (
                <li key={s.id} className="flex flex-wrap items-start gap-3 px-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">
                      {s.name} <span className="font-normal text-muted">· {labelOf(SOURCE_KIND, s.kind)} · {labelOf(ACCESS_METHOD, s.accessMethod)}</span>
                    </p>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      <StatusBadge tone={reviewTone(s.authorizationStatus)}>Authorization: {labelOf(REVIEW_STATUS, s.authorizationStatus)}</StatusBadge>
                      <StatusBadge tone={reviewTone(s.termsReviewStatus)}>Terms: {labelOf(REVIEW_STATUS, s.termsReviewStatus)}</StatusBadge>
                      {s.ready ? <Badge tone="success">Can deliver inquiries</Badge> : <Badge tone="warning">Blocked until both reviews are approved</Badge>}
                      {s.ingestEnabled && <Badge tone="primary">Signed webhook on</Badge>}
                    </div>
                    <p className="mt-1 text-xs text-muted">
                      {s.leads30d} inquiries in 30 days{s.lastSyncAt && ` · last received ${fmtDateTime(s.lastSyncAt, workspace.timezone)}`}
                    </p>
                    {s.lastError && <p className="mt-1 text-xs text-error-fg">{s.lastError}</p>}
                  </div>
                  <div className="flex gap-1.5">
                    {canIntegrate && s.ready && (s.accessMethod === 'webhook' || s.accessMethod === 'api') && (
                      <Button size="sm" onClick={() => setSecretFor(s)}>
                        {s.ingestEnabled ? 'Rotate secret' : 'Set up webhook'}
                      </Button>
                    )}
                    {canEdit && (
                      <Button size="sm" variant="ghost" onClick={() => setEditing(s)}>
                        Edit
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )
        }
      </Async>
      {editing && <SourceDialog source={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {secretFor && <SecretDialog source={secretFor} onClose={() => setSecretFor(null)} />}
    </Panel>
  );
}

function SourceDialog({ source, onClose }: { source: Source | null; onClose: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({
    name: source?.name ?? '',
    kind: source?.kind ?? 'website_form',
    officialUrl: source?.officialUrl ?? '',
    accessMethod: source?.accessMethod ?? 'webhook',
    authorizationStatus: source?.authorizationStatus ?? 'pending',
    termsReviewStatus: source?.termsReviewStatus ?? 'pending',
    permittedFields: source?.permittedFields.join(', ') ?? '',
    serviceCategories: source?.serviceCategories ?? [],
    notes: source?.notes ?? '',
  });
  const save = useApiMutation(() => {
    const body = { ...f, officialUrl: f.officialUrl.trim() || null, permittedFields: f.permittedFields.split(',').map((x) => x.trim()).filter(Boolean) };
    return source ? api.patch(`/sources/${source.id}`, body) : api.post('/sources', body);
  }, ['/sources']);
  const err = save.error;
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={source ? `Edit ${source.name}` : 'Add lead source'}
      description="Approve a source only after confirming you are allowed to receive its data and that its terms permit this use."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: () => {
                    toast('Source saved');
                    onClose();
                  } })}>
            Save
          </Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" required error={err?.fieldError('name')}>
          <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="Kind">
          <Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })} options={options(SOURCE_KIND)} />
        </Field>
        <Field label="Access method">
          <Select value={f.accessMethod} onChange={(e) => setF({ ...f, accessMethod: e.target.value })} options={options(ACCESS_METHOD)} />
        </Field>
        <Field label="Official URL" error={err?.fieldError('officialUrl')}>
          <Input type="url" value={f.officialUrl} onChange={(e) => setF({ ...f, officialUrl: e.target.value })} />
        </Field>
        <Field label="Authorization review">
          <Select value={f.authorizationStatus} onChange={(e) => setF({ ...f, authorizationStatus: e.target.value })} options={options(REVIEW_STATUS)} />
        </Field>
        <Field label="Terms review">
          <Select value={f.termsReviewStatus} onChange={(e) => setF({ ...f, termsReviewStatus: e.target.value })} options={options(REVIEW_STATUS)} />
        </Field>
        <Field label="Permitted fields" hint="Comma-separated, e.g. firstName, phone, service" className="sm:col-span-2" error={err?.fieldError('permittedFields')}>
          <Input value={f.permittedFields} onChange={(e) => setF({ ...f, permittedFields: e.target.value })} />
        </Field>
        <fieldset className="sm:col-span-2">
          <legend className="mb-1 text-xs font-medium">Approved services (none means all)</legend>
          <div className="grid gap-1 sm:grid-cols-2">
            {options(SERVICE_CATEGORY).map((o) => (
              <Checkbox
                key={o.value}
                label={o.label}
                checked={f.serviceCategories.includes(o.value)}
                onChange={(on) => setF({ ...f, serviceCategories: on ? [...f.serviceCategories, o.value] : f.serviceCategories.filter((x) => x !== o.value) })}
              />
            ))}
          </div>
        </fieldset>
        <Field label="Review notes" className="sm:col-span-2">
          <Textarea value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
        </Field>
        <div className="sm:col-span-2">
          <FormError error={err && !err.details.fields ? err : null} />
        </div>
      </div>
    </Dialog>
  );
}

function SecretDialog({ source, onClose }: { source: Source; onClose: () => void }) {
  const toast = useToast();
  const issue = useApiMutation(() => api.post<{ secret: string; endpoint: string; signatureHeader: string; algorithm: string }>(`/sources/${source.id}/ingest-secret`), ['/sources']);
  const r = issue.data;
  const copy = (v: string) => navigator.clipboard.writeText(v).then(() => toast('Copied'), () => toast('Copy failed; select the text instead', 'error'));
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Webhook for ${source.name}`}
      description={source.ingestEnabled ? 'Rotating issues a new secret immediately; the old one stops working.' : 'Issue a signing secret for your website form to submit inquiries.'}
      footer={
        r ? (
          <Button variant="primary" onClick={onClose}>
            I have stored the secret
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" loading={issue.isPending} onClick={() => issue.mutate(undefined)}>
              {source.ingestEnabled ? 'Rotate secret' : 'Issue secret'}
            </Button>
          </>
        )
      }
    >
      {r ? (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-warning-fg">This secret is shown once. Store it in your website's server configuration, never in browser code.</p>
          {[
            ['Endpoint', r.endpoint],
            ['Signature header', r.signatureHeader],
            ['Signature', r.algorithm],
            ['Secret', r.secret],
          ].map(([k, v]) => (
            <div key={k}>
              <p className="text-xs text-muted">{k}</p>
              <div className="flex items-center gap-1">
                <code className="min-w-0 flex-1 rounded border border-line bg-subtle px-2 py-1 text-xs break-all">{v}</code>
                <IconButton label={`Copy ${k}`} onClick={() => copy(v!)}>
                  <Copy className="size-3.5" />
                </IconButton>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <FormError error={issue.error} />
      )}
    </Dialog>
  );
}

function Campaigns() {
  const toast = useToast();
  const q = useApiQuery<Campaign[]>('/campaigns');
  const sources = useApiQuery<Source[]>('/sources').data ?? [];
  const canEdit = useCan('campaigns.edit');
  const [editing, setEditing] = useState<Campaign | 'new' | null>(null);
  const columns: Column<Campaign>[] = [
    { key: 'name', header: 'Campaign', render: (c) => <span className="font-medium">{c.name}</span> },
    { key: 'source', header: 'Source', render: (c) => c.source?.name ?? '—' },
    { key: 'channel', header: 'Channel', render: (c) => c.channel || '—' },
    { key: 'dates', header: 'Runs', render: (c) => (c.startsOn ? `${fmtDate(c.startsOn, 'UTC')} – ${c.endsOn ? fmtDate(c.endsOn, 'UTC') : 'ongoing'}` : '—') },
    { key: 'leads', header: 'Inquiries', align: 'right', render: (c) => c._count.leads },
    { key: 'spend', header: 'Spend', align: 'right', render: (c) => formatMoney(c.spendMinor) },
    { key: 'cpl', header: 'Cost per inquiry', align: 'right', render: (c) => (c._count.leads ? formatMoney(Math.round(c.spendMinor / c._count.leads)) : '—') },
    { key: 'active', header: 'Status', render: (c) => (c.active ? <StatusBadge tone="success">Active</StatusBadge> : <StatusBadge tone="neutral">Ended</StatusBadge>) },
  ];
  const c = editing === 'new' ? null : editing;
  return (
    <>
      <div className="mb-3 flex justify-end">
        <Gate any={['campaigns.edit']}>
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>
            New campaign
          </Button>
        </Gate>
      </div>
      <DataTable
        label="Campaigns"
        storageKey="campaigns"
        columns={columns}
        rows={q.data}
        onRowClick={canEdit ? setEditing : undefined}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={<EmptyState title="No campaigns yet">Campaigns let you attribute inquiries and spend, using the campaign ID your website form sends.</EmptyState>}
      />
      {editing && (
        <FormDialog
          open
          onClose={() => setEditing(null)}
          title={c ? 'Edit campaign' : 'New campaign'}
          fields={[
            { name: 'name', label: 'Name', required: true, wide: true },
            { name: 'sourceId', label: 'Source', type: 'select', options: sources.map((s) => ({ value: s.id, label: s.name })) },
            { name: 'channel', label: 'Channel', placeholder: 'e.g. Google Ads, newsletter' },
            { name: 'externalId', label: 'External campaign ID', hint: 'The ID in your ad platform, if any' },
            { name: 'startsOn', label: 'Starts on', type: 'date' },
            { name: 'endsOn', label: 'Ends on', type: 'date' },
            { name: 'active', label: 'Active', type: 'checkbox' },
          ]}
          initial={{ name: c?.name ?? '', sourceId: c?.sourceId ?? '', channel: c?.channel ?? '', externalId: c?.externalId ?? '', startsOn: c?.startsOn?.slice(0, 10) ?? '', endsOn: c?.endsOn?.slice(0, 10) ?? '', active: c?.active ?? true }}
          submit={(b) => (c ? api.patch(`/campaigns/${c.id}`, { sourceId: null, externalId: null, startsOn: null, endsOn: null, ...b }) : api.post('/campaigns', b))}
          invalidates={['/campaigns']}
          onDone={() => toast('Campaign saved')}
        />
      )}
    </>
  );
}

function SpendList() {
  const toast = useToast();
  const list = useListState();
  const q = useApiQuery<Page<Spend>>(`/spend${qs({ campaignId: list.get('campaignId'), page: list.page })}`);
  const campaigns = useApiQuery<Campaign[]>('/campaigns').data ?? [];
  const canEdit = useCan('campaigns.edit');
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Spend | null>(null);
  const del = useApiMutation((id: string) => api.del(`/spend/${id}`), ['/spend', '/campaigns', '/dashboard', '/reports']);
  const columns: Column<Spend>[] = [
    { key: 'date', header: 'Date', render: (s) => fmtDate(s.spentOn, 'UTC') },
    { key: 'campaign', header: 'Campaign', render: (s) => s.campaign.name },
    { key: 'amount', header: 'Amount', align: 'right', render: (s) => formatMoney(s.amountMinor) },
    { key: 'note', header: 'Note', render: (s) => <span className="text-muted">{s.note || '—'}</span> },
    {
      key: 'del',
      header: '',
      align: 'right',
      render: (s) =>
        canEdit && (
          <IconButton label="Delete spend entry" onClick={() => setRemoving(s)}>
            <Trash2 className="size-4" />
          </IconButton>
        ),
    },
  ];
  return (
    <>
      <div className="mb-3 flex flex-wrap justify-between gap-2">
        <Select aria-label="Campaign" value={list.get('campaignId')} onChange={(e) => list.set({ campaignId: e.target.value })} placeholder="All campaigns" options={campaigns.map((c) => ({ value: c.id, label: c.name }))} className="w-56" />
        <Gate any={['campaigns.edit']}>
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setAdding(true)} disabled={!campaigns.length}>
            Record spend
          </Button>
        </Gate>
      </div>
      <DataTable
        label="Acquisition spend"
        storageKey="spend"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        onPage={(p) => list.set({ page: String(p) }, false)}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={<EmptyState title="No spend recorded">Without spend, customer acquisition cost shows as Not available.</EmptyState>}
      />
      <FormDialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Record acquisition spend"
        fields={[
          { name: 'campaignId', label: 'Campaign', type: 'select', required: true, options: campaigns.map((c) => ({ value: c.id, label: c.name })), wide: true },
          { name: 'spentOn', label: 'Date', type: 'date', required: true },
          { name: 'amountMinor', label: 'Amount (USD)', type: 'money', required: true },
          { name: 'note', label: 'Note', type: 'textarea', wide: true },
        ]}
        submit={(b) => api.post('/spend', b)}
        invalidates={['/spend', '/campaigns', '/dashboard', '/reports']}
        onDone={() => toast('Spend recorded')}
      />
      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        title="Delete spend entry?"
        body={removing && `${formatMoney(removing.amountMinor)} on ${fmtDate(removing.spentOn, 'UTC')} for ${removing.campaign.name}. The deletion is recorded in the audit log.`}
        confirmLabel="Delete"
        danger
        loading={del.isPending}
        error={del.error}
        onConfirm={() => removing && del.mutate(removing.id, { onSuccess: () => {
              setRemoving(null);
              toast('Spend entry deleted');
            } })}
      />
    </>
  );
}
