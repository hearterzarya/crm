import { LEAD_ORIGIN, SERVICE_CATEGORY } from '@everthere/shared';
import { ExternalLink, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { DataTable, NoResults, useListState, type Column } from '../components/DataTable';
import { Gate, labelOf, options } from '../components/domain';
import { FormDialog } from '../components/FormDialog';
import { Badge, Button, Dialog, EmptyState, FormError, Input, PageHeader, Select, Tabs, useToast } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery, type Page } from '../lib/api';
import { fmtDate } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Signal = { id: string; title: string; summary: string; url: string | null; serviceCategory: string; status: 'new' | 'relevant' | 'dismissed' | 'converted'; postedAt: string | null; createdAt: string; source: { name: string }; linkedLeadId: string | null };
type Source = { id: string; name: string; ready: boolean; serviceCategories: string[] };
type Status = 'new' | 'relevant' | 'dismissed' | 'converted';

/**
 * Customer discovery is market research: demand signals from approved sources, reviewed by people.
 * It holds no personal data and never creates a contact; a signal is only linked to an inquiry the customer submitted.
 */
export function DiscoveryPage() {
  const { workspace } = useMe();
  const toast = useToast();
  const list = useListState({ status: 'new' });
  const canReview = useCan('discovery.review');
  const [addOpen, setAddOpen] = useState(false);
  const [linking, setLinking] = useState<Signal | null>(null);
  const status = list.get('status') as Status;
  const q = useApiQuery<Page<Signal> & { counts: Partial<Record<Status, number>> }>(`/discovery${qs({ status, category: list.get('category'), sourceId: list.get('sourceId'), q: list.get('q'), page: list.page })}`);
  const sources = useApiQuery<Source[]>('/sources').data ?? [];
  const review = useApiMutation((b: { id: string; status: 'relevant' | 'dismissed' | 'new' }) => api.post(`/discovery/${b.id}/review`, { status: b.status }), ['/discovery', '/sources']);
  const act = (s: Signal, to: 'relevant' | 'dismissed' | 'new') => review.mutate({ id: s.id, status: to }, { onError: (e) => toast(e.message, 'error') });
  const counts = q.data?.counts ?? {};
  const columns: Column<Signal>[] = [
    {
      key: 'title',
      header: 'Signal',
      render: (s) => (
        <div className="min-w-0 max-w-xl">
          <p className="font-medium">{s.title}</p>
          {s.summary && <p className="line-clamp-2 text-xs text-muted">{s.summary}</p>}
        </div>
      ),
    },
    { key: 'category', header: 'Service', render: (s) => labelOf(SERVICE_CATEGORY, s.serviceCategory) },
    { key: 'source', header: 'Source', render: (s) => s.source.name },
    { key: 'posted', header: 'Posted', render: (s) => fmtDate(s.postedAt ?? s.createdAt, workspace.timezone) },
    {
      key: 'link',
      header: 'Origin',
      render: (s) =>
        s.url ? (
          <a href={s.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 text-primary hover:underline">
            View <ExternalLink className="size-3" aria-hidden />
          </a>
        ) : (
          '—'
        ),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      render: (s) =>
        s.status === 'converted' ? (
          s.linkedLeadId && (
            <Link to={`/leads?open=${s.linkedLeadId}`} className="text-sm text-primary hover:underline">
              Linked inquiry
            </Link>
          )
        ) : canReview ? (
          <span className="inline-flex gap-1">
            {s.status !== 'relevant' && (
              <Button size="sm" onClick={() => act(s, 'relevant')}>
                Relevant
              </Button>
            )}
            {s.status !== 'dismissed' && (
              <Button size="sm" variant="ghost" onClick={() => act(s, 'dismissed')}>
                Dismiss
              </Button>
            )}
            {s.status !== 'new' && (
              <Button size="sm" variant="ghost" onClick={() => act(s, 'new')}>
                Back to new
              </Button>
            )}
            {s.status === 'relevant' && (
              <Button size="sm" variant="primary" onClick={() => setLinking(s)}>
                Link inquiry
              </Button>
            )}
          </span>
        ) : null,
    },
  ];
  const tab = (k: Status, label: string) => ({ key: k, label: <>{label} <span className="text-muted num">{counts[k] ?? 0}</span></> });
  return (
    <>
      <PageHeader
        title="Customer discovery"
        description="Demand signals from approved sources, for market research. No personal data is collected here and no one is contacted from this page."
        actions={
          <Gate any={['discovery.review']}>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setAddOpen(true)}>
              Add signal
            </Button>
          </Gate>
        }
      />
      <Tabs tabs={[tab('new', 'To review'), tab('relevant', 'Relevant'), tab('converted', 'Linked'), tab('dismissed', 'Dismissed')]} value={status} onChange={(k) => list.set({ status: k })} />
      <div className="my-3 flex flex-wrap gap-2">
        <Input type="search" aria-label="Search signals" placeholder="Search — press Enter" defaultValue={list.get('q')} onKeyDown={(e) => e.key === 'Enter' && list.set({ q: e.currentTarget.value })} className="w-60" />
        <Select aria-label="Service" value={list.get('category')} onChange={(e) => list.set({ category: e.target.value })} placeholder="Any service" options={options(SERVICE_CATEGORY)} className="w-52" />
        <Select aria-label="Source" value={list.get('sourceId')} onChange={(e) => list.set({ sourceId: e.target.value })} placeholder="Any source" options={sources.map((s) => ({ value: s.id, label: s.name }))} className="w-48" />
      </div>
      <DataTable
        label="Demand signals"
        storageKey="discovery"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        onPage={(p) => list.set({ page: String(p) }, false)}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={
          <NoResults filtered={!!(list.get('q') || list.get('category') || list.get('sourceId'))}>
            <EmptyState title={status === 'new' ? 'Nothing waiting for review' : 'No signals here'}>Signals arrive from sources that passed authorization and terms review on the Campaigns and lead sources page.</EmptyState>
          </NoResults>
        }
      />
      <FormDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add demand signal"
        description="Record an aggregate signal from an approved source, such as a public question about a service. Do not enter names, phone numbers or emails."
        fields={[
          { name: 'sourceId', label: 'Source', type: 'select', required: true, options: sources.filter((s) => s.ready).map((s) => ({ value: s.id, label: s.name })), wide: true },
          { name: 'serviceCategory', label: 'Service', type: 'select', required: true, options: options(SERVICE_CATEGORY) },
          { name: 'externalRef', label: 'Reference at source', required: true, hint: 'Used to avoid recording the same signal twice' },
          { name: 'title', label: 'Title', required: true, wide: true },
          { name: 'summary', label: 'Summary', type: 'textarea', wide: true },
          { name: 'url', label: 'Link', type: 'url', wide: true },
          { name: 'postedAt', label: 'Posted at', type: 'datetime' },
        ]}
        submit={(b) => api.post<{ duplicate?: boolean }>('/discovery', b)}
        invalidates={['/discovery', '/sources']}
        onDone={(r) => toast(r.duplicate ? 'This signal was already recorded' : 'Signal added')}
      />
      {linking && <LinkDialog signal={linking} onClose={() => setLinking(null)} />}
    </>
  );
}

type LeadHit = { id: string; name: string; origin: string; createdAt: string };

function LinkDialog({ signal, onClose }: { signal: Signal; onClose: () => void }) {
  const { workspace } = useMe();
  const toast = useToast();
  const [search, setSearch] = useState('');
  const hits = useApiQuery<Page<LeadHit>>(search.trim().length >= 2 ? `/leads${qs({ q: search.trim(), pageSize: 10 })}` : null);
  const link = useApiMutation((leadId: string) => api.post(`/discovery/${signal.id}/link`, { leadId }), ['/discovery']);
  const linkable = (l: LeadHit) => l.origin === 'customer_inquiry' || l.origin === 'callback_request';
  return (
    <Dialog open onClose={onClose} title="Link to a customer inquiry" description="Only inquiries the customer submitted themselves can be linked. This records attribution; it does not contact anyone.">
      <div className="flex flex-col gap-3">
        <Input type="search" aria-label="Search inquiries" placeholder="Customer name, phone or email" value={search} onChange={(e) => setSearch(e.target.value)} autoFocus />
        <ul className="divide-y divide-line rounded border border-line">
          {hits.data?.items.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-2 px-2.5 py-2 text-sm">
              <span>
                {l.name} <span className="text-xs text-muted">· {fmtDate(l.createdAt, workspace.timezone)} · {labelOf(LEAD_ORIGIN, l.origin)}</span>
              </span>
              {linkable(l) ? (
                <Button
                  size="sm"
                  loading={link.isPending && link.variables === l.id}
                  onClick={() =>
                    link.mutate(l.id, {
                      onSuccess: () => {
                        toast('Signal linked');
                        onClose();
                      },
                    })
                  }
                >
                  Link
                </Button>
              ) : (
                <Badge>Not customer-submitted</Badge>
              )}
            </li>
          ))}
          {hits.data?.items.length === 0 && <li className="px-2.5 py-2 text-sm text-muted">No matching inquiries</li>}
        </ul>
        <FormError error={link.error} />
      </div>
    </Dialog>
  );
}
