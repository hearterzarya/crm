import { LEAD_ORIGIN, LEAD_STATUS, SERVICE_CATEGORY, formatPhone } from '@everthere/shared';
import { Download, Plus, Save } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { DataTable, NoResults, useListState, type Column } from '../components/DataTable';
import { AgentSelect, EligibilityChecks, Gate, LeadStatusBadge, labelOf, NewInquiryDialog, options, ScoreBadge, ScoreBreakdown, type Eligibility } from '../components/domain';
import { Async, Badge, Button, Drawer, EmptyState, Field, FormError, Input, KeyValue, PageHeader, Select, Textarea, useToast } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery, type Page } from '../lib/api';
import { fmtDateTime, fmtRelative } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type LeadRow = {
  id: string;
  customerId: string;
  name: string;
  phone: string | null;
  email: string | null;
  state: string | null;
  doNotContact: boolean;
  status: string;
  origin: string;
  requestedService: string;
  score: number | null;
  scoreBand: string | null;
  callbackRequested: boolean;
  nextActionAt: string | null;
  lastInteractionAt: string | null;
  assignedTo: { id: string; name: string } | null;
  source: { id: string; name: string } | null;
  createdAt: string;
  version: number;
};

const FILTER_KEYS = ['q', 'status', 'assignee', 'service', 'band', 'callback', 'sourceId'] as const;

export function LeadsPage() {
  const { workspace } = useMe();
  const tz = workspace.timezone;
  const list = useListState({ sort: 'createdAt', dir: 'desc' });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [assignee, setAssignee] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  // The open lead lives in the URL so notifications and shared links can point at it.
  const open = list.get('open');
  const toast = useToast();
  const canExport = useCan('data.export');
  const filters = Object.fromEntries(FILTER_KEYS.map((k) => [k, list.get(k)]));
  const q = useApiQuery<Page<LeadRow>>(`/leads${qs({ ...filters, page: list.page, sort: list.get('sort'), dir: list.get('dir') })}`);
  const sources = useApiQuery<{ id: string; name: string }[]>(useCan('campaigns.view') ? '/sources' : null).data ?? [];
  const assign = useApiMutation((b: { leadIds: string[]; assigneeId: string | null }) => api.post<{ assigned: string[]; skipped: { leadId: string; reasons: string[] }[] }>('/leads/assign', b), ['/leads']);
  const filtered = FILTER_KEYS.some((k) => list.get(k));

  const columns: Column<LeadRow>[] = [
    {
      key: 'name',
      header: 'Customer',
      render: (l) => (
        <div className="min-w-40">
          <Link to={`/customers/${l.customerId}`} onClick={(e) => e.stopPropagation()} className="font-medium hover:underline">
            {l.name}
          </Link>
          {l.doNotContact && (
            <Badge tone="error" className="ml-1.5">
              DNC
            </Badge>
          )}
          <p className="text-xs text-muted num">{l.phone ? formatPhone(l.phone) : (l.email ?? 'No contact method')}</p>
        </div>
      ),
    },
    { key: 'status', header: 'Status', sort: 'status', render: (l) => <LeadStatusBadge status={l.status} /> },
    { key: 'service', header: 'Requested service', render: (l) => labelOf(SERVICE_CATEGORY, l.requestedService) },
    { key: 'score', header: 'Score', sort: 'score', render: (l) => <ScoreBadge score={l.score} band={l.scoreBand} /> },
    { key: 'agent', header: 'Assigned to', render: (l) => l.assignedTo?.name ?? <span className="text-muted">Unassigned</span> },
    { key: 'source', header: 'Source', render: (l) => l.source?.name ?? <span className="text-muted">{labelOf(LEAD_ORIGIN, l.origin)}</span> },
    { key: 'state', header: 'State', optional: true, render: (l) => l.state ?? '—' },
    { key: 'next', header: 'Next action', sort: 'nextActionAt', optional: true, render: (l) => (l.nextActionAt ? fmtDateTime(l.nextActionAt, tz) : '—') },
    { key: 'last', header: 'Last interaction', sort: 'lastInteractionAt', optional: true, render: (l) => fmtRelative(l.lastInteractionAt) },
    { key: 'created', header: 'Received', sort: 'createdAt', render: (l) => <span className="text-muted num">{fmtDateTime(l.createdAt, tz)}</span> },
  ];

  const doAssign = (assigneeId: string | null) =>
    assign.mutate(
      { leadIds: [...selected], assigneeId },
      {
        onSuccess: (r) => {
          toast(`${r.assigned.length} assigned${r.skipped.length ? `, ${r.skipped.length} blocked by the eligibility check` : ''}`, r.skipped.length ? 'error' : 'success');
          setSelected(new Set());
        },
        onError: (e) => toast(e.message, 'error'),
      },
    );

  return (
    <>
      <PageHeader
        title="All leads"
        description="Customer requests for help. Communication eligibility is checked separately from sales qualification."
        actions={
          <>
            {canExport && (
              <a href={`/api/v1/exports/leads${qs({ ...filters, format: 'csv' })}`} className="inline-flex h-8 items-center gap-1.5 rounded border border-line-strong bg-surface px-3 text-sm font-medium hover:bg-subtle">
                <Download className="size-4" aria-hidden /> Export CSV
              </a>
            )}
            <Gate any={['leads.edit']}>
              <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setNewOpen(true)}>
                New inquiry
              </Button>
            </Gate>
          </>
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input type="search" aria-label="Search leads" placeholder="Name, phone or email" defaultValue={list.get('q')} onKeyDown={(e) => e.key === 'Enter' && list.set({ q: e.currentTarget.value })} className="w-56" />
        <Select aria-label="Status" value={list.get('status')} onChange={(e) => list.set({ status: e.target.value })} placeholder="All statuses" options={options(LEAD_STATUS)} className="w-44" />
        <Select aria-label="Requested service" value={list.get('service')} onChange={(e) => list.set({ service: e.target.value })} placeholder="All services" options={options(SERVICE_CATEGORY)} className="w-48" />
        <Select
          aria-label="Score band"
          value={list.get('band')}
          onChange={(e) => list.set({ band: e.target.value })}
          placeholder="Any score"
          options={[{ value: 'high', label: 'High (75+)' }, { value: 'medium', label: 'Medium (50–74)' }, { value: 'needs_qualification', label: 'Needs qualification' }, { value: 'insufficient', label: 'Insufficient (<25)' }]}
          className="w-44"
        />
        <Gate any={['leads.view_all']}>
          <Select aria-label="Assignee" value={list.get('assignee')} onChange={(e) => list.set({ assignee: e.target.value })} placeholder="Anyone" options={[{ value: 'me', label: 'Assigned to me' }, { value: 'unassigned', label: 'Unassigned' }]} className="w-40" />
        </Gate>
        {sources.length > 0 && <Select aria-label="Source" value={list.get('sourceId')} onChange={(e) => list.set({ sourceId: e.target.value })} placeholder="All sources" options={sources.map((s) => ({ value: s.id, label: s.name }))} className="w-40" />}
        <Select aria-label="Callback" value={list.get('callback')} onChange={(e) => list.set({ callback: e.target.value })} placeholder="Callback: any" options={[{ value: 'true', label: 'Callback requested' }, { value: 'false', label: 'No callback' }]} className="w-40" />
        {filtered && (
          <Button variant="ghost" size="sm" onClick={() => list.set(Object.fromEntries(FILTER_KEYS.map((k) => [k, null])))}>
            Clear filters
          </Button>
        )}
      </div>
      {selected.size > 0 && (
        <section className="mb-3 flex flex-wrap items-center gap-2 rounded border border-primary/40 bg-primary-soft px-3 py-2 text-sm" aria-label="Bulk actions">
          <span className="font-medium num">{selected.size} selected</span>
          <Gate any={['leads.assign']}>
            <AgentSelect aria-label="Assign to" value={assignee} onChange={setAssignee} placeholder="Choose agent" />
            <Button size="sm" variant="primary" disabled={!assignee} loading={assign.isPending} onClick={() => doAssign(assignee)}>
              Assign
            </Button>
            <Button size="sm" onClick={() => doAssign(null)}>
              Unassign
            </Button>
          </Gate>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            Clear selection
          </Button>
        </section>
      )}
      <DataTable
        label="Leads"
        storageKey="leads"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        sort={list.get('sort')}
        dir={list.get('dir') as 'asc' | 'desc'}
        onSort={(sort, dir) => list.set({ sort, dir })}
        onPage={(page) => list.set({ page: String(page) }, false)}
        onRowClick={(l) => list.set({ open: l.id }, false)}
        selectable={useCan('leads.assign')}
        selected={selected}
        onSelect={setSelected}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={
          <NoResults filtered={filtered}>
            <EmptyState title="No leads yet">Leads appear when customers submit inquiries, request callbacks, or are imported with documented provenance.</EmptyState>
          </NoResults>
        }
      />
      <NewInquiryDialog open={newOpen} onClose={() => setNewOpen(false)} />
      {open && <LeadDrawer id={open} onClose={() => list.set({ open: null }, false)} />}
    </>
  );
}

type LeadDetail = LeadRow & {
  problemDescription: string;
  deviceCategory: string | null;
  serviceInterest: string | null;
  preferredCallbackAt: string | null;
  lostReason: string | null;
  customer: { id: string; firstName: string; lastName: string; timezone: string | null; state: string | null; contactMethods: { id: string; type: string; value: string; masked: boolean }[] };
  campaign: { id: string; name: string } | null;
  scores: { id: string; ruleVersion: number; score: number; band: string; reason: string; calculatedAt: string; breakdown: { factor: string; label: string; points: number; met: boolean }[] }[];
  eligibility: { phone: Eligibility; email: Eligibility };
};

function LeadDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { workspace } = useMe();
  const tz = workspace.timezone;
  const toast = useToast();
  const q = useApiQuery<LeadDetail>(`/leads/${id}`);
  const [status, setStatus] = useState('');
  const [lostReason, setLostReason] = useState('');
  const [note, setNote] = useState('');
  const update = useApiMutation((b: Record<string, unknown>) => api.patch(`/leads/${id}`, b), ['/leads', '/dashboard']);
  const addNote = useApiMutation((body: string) => api.post(`/leads/${id}/notes`, { body }), ['/leads', '/customers']);
  const canEdit = useCan('leads.edit');

  return (
    <Drawer open onClose={onClose} title={q.data ? `${q.data.customer.firstName} ${q.data.customer.lastName}` : 'Lead'} actions={q.data && <Link to={`/customers/${q.data.customerId}`} className="text-sm text-primary hover:underline">Open customer</Link>}>
      <Async q={q} rows={10}>
        {(l) => {
          const latest = l.scores[0];
          return (
            <div className="flex flex-col gap-5">
              <div className="flex flex-wrap items-center gap-2">
                <LeadStatusBadge status={l.status} />
                <ScoreBadge score={l.score} band={l.scoreBand} />
                {l.callbackRequested && <Badge tone="primary">Callback requested</Badge>}
              </div>
              <KeyValue
                items={[
                  ['Requested service', labelOf(SERVICE_CATEGORY, l.requestedService)],
                  ['Problem', l.problemDescription || '—'],
                  ['Contact', l.customer.contactMethods.map((m) => m.value).join(', ') || '—'],
                  ['Customer time zone', l.customer.timezone ?? 'Unknown'],
                  ['Preferred callback', l.preferredCallbackAt ? fmtDateTime(l.preferredCallbackAt, l.customer.timezone ?? tz) : '—'],
                  ['Origin', labelOf(LEAD_ORIGIN, l.origin)],
                  ['Source / campaign', [l.source?.name, l.campaign?.name].filter(Boolean).join(' / ') || '—'],
                  ['Assigned to', l.assignedTo?.name ?? 'Unassigned'],
                  ['Received', fmtDateTime(l.createdAt, tz)],
                ]}
              />
              <section className="grid gap-4 sm:grid-cols-2">
                <EligibilityChecks title="Phone contact" e={l.eligibility.phone} />
                <EligibilityChecks title="Email contact" e={l.eligibility.email} />
              </section>
              {latest && (
                <section>
                  <h3 className="mb-1.5">
                    Score {latest.score} <span className="font-normal text-muted">· rules v{latest.ruleVersion} · {fmtRelative(latest.calculatedAt)}</span>
                  </h3>
                  <ScoreBreakdown breakdown={latest.breakdown} />
                  <p className="mt-2 text-xs text-muted">Scores use only what the customer asked for and what was verified. Age or perceived vulnerability are never inputs.</p>
                </section>
              )}
              {canEdit && (
                <section className="flex flex-col gap-2">
                  <h3>Update status</h3>
                  <div className="flex flex-wrap items-end gap-2">
                    <Select aria-label="New status" value={status} onChange={(e) => setStatus(e.target.value)} placeholder="Choose status" options={options(LEAD_STATUS).filter((o) => o.value !== l.status && o.value !== 'duplicate')} className="w-52" />
                    {status === 'closed_lost' && <Input aria-label="Lost reason" placeholder="Reason (required)" value={lostReason} onChange={(e) => setLostReason(e.target.value)} className="w-56" />}
                    <Button
                      variant="primary"
                      disabled={!status}
                      loading={update.isPending}
                      onClick={() =>
                        update.mutate(
                          { status, version: l.version, ...(status === 'closed_lost' ? { lostReason } : {}) },
                          {
                            onSuccess: () => {
                              toast('Status updated');
                              setStatus('');
                              q.refetch();
                            },
                          },
                        )
                      }
                    >
                      Save
                    </Button>
                  </div>
                  <FormError error={update.error} />
                </section>
              )}
              {canEdit && (
                <section className="flex flex-col gap-2">
                  <Field label="Add note">
                    <Textarea value={note} onChange={(e) => setNote(e.target.value)} />
                  </Field>
                  <div>
                    <Button
                      icon={<Save className="size-4" />}
                      disabled={!note.trim()}
                      loading={addNote.isPending}
                      onClick={() =>
                        addNote.mutate(note, {
                          onSuccess: () => {
                            setNote('');
                            toast('Note saved');
                          },
                        })
                      }
                    >
                      Save note
                    </Button>
                  </div>
                  <FormError error={addNote.error} />
                </section>
              )}
            </div>
          );
        }}
      </Async>
    </Drawer>
  );
}
