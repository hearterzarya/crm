import { formatPhone } from '@everthere/shared';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { DataTable, NoResults, useListState, type Column } from '../components/DataTable';
import { Gate, NewInquiryDialog } from '../components/domain';
import { Badge, Button, EmptyState, Input, PageHeader, Select } from '../components/ui';
import { qs, useApiQuery, type Page } from '../lib/api';
import { fmtDate } from '../lib/format';
import { useMe } from '../lib/session';

type CustomerRow = { id: string; name: string; phone: string | null; email: string | null; state: string | null; doNotContact: boolean; leads: number; tickets: number; payments: number; activeMembership: boolean; createdAt: string };

export function CustomersPage() {
  const { workspace } = useMe();
  const navigate = useNavigate();
  const list = useListState({ sort: 'createdAt', dir: 'desc' });
  const [newOpen, setNewOpen] = useState(false);
  const q = useApiQuery<Page<CustomerRow>>(`/customers${qs({ q: list.get('q'), dnc: list.get('dnc'), page: list.page, sort: list.get('sort'), dir: list.get('dir') })}`);
  const columns: Column<CustomerRow>[] = [
    { key: 'name', header: 'Name', sort: 'lastName', render: (c) => <span className="font-medium">{c.name}</span> },
    { key: 'phone', header: 'Phone', render: (c) => <span className="num">{c.phone ? formatPhone(c.phone) : '—'}</span> },
    { key: 'email', header: 'Email', render: (c) => c.email ?? '—' },
    { key: 'state', header: 'State', render: (c) => c.state ?? '—' },
    {
      key: 'flags',
      header: 'Status',
      render: (c) => (
        <span className="flex gap-1">
          {c.doNotContact && <Badge tone="error">Do not contact</Badge>}
          {c.activeMembership && <Badge tone="success">Member</Badge>}
        </span>
      ),
    },
    { key: 'leads', header: 'Inquiries', align: 'right', render: (c) => c.leads },
    { key: 'tickets', header: 'Tickets', align: 'right', render: (c) => c.tickets },
    { key: 'payments', header: 'Payments', align: 'right', optional: true, render: (c) => c.payments },
    { key: 'created', header: 'Since', sort: 'createdAt', render: (c) => <span className="text-muted">{fmtDate(c.createdAt, workspace.timezone)}</span> },
  ];
  const filtered = !!(list.get('q') || list.get('dnc'));
  return (
    <>
      <PageHeader
        title="Customers"
        description="One record per person, matched on verified phone or email, never on name alone."
        actions={
          <Gate any={['leads.edit']}>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setNewOpen(true)}>
              New inquiry
            </Button>
          </Gate>
        }
      />
      <div className="mb-3 flex flex-wrap gap-2">
        <Input type="search" aria-label="Search customers" placeholder="Name, phone or email — press Enter" defaultValue={list.get('q')} onKeyDown={(e) => e.key === 'Enter' && list.set({ q: e.currentTarget.value })} className="w-64" />
        <Select aria-label="Contact status" value={list.get('dnc')} onChange={(e) => list.set({ dnc: e.target.value })} placeholder="Any contact status" options={[{ value: 'false', label: 'Contactable records' }, { value: 'true', label: 'Do not contact' }]} className="w-48" />
      </div>
      <DataTable
        label="Customers"
        storageKey="customers"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        sort={list.get('sort')}
        dir={list.get('dir') as 'asc' | 'desc'}
        onSort={(sort, dir) => list.set({ sort, dir })}
        onPage={(p) => list.set({ page: String(p) }, false)}
        onRowClick={(c) => navigate(`/customers/${c.id}`)}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={
          <NoResults filtered={filtered}>
            <EmptyState title="No customers yet">Customers are created from inquiries, callbacks, approved imports or GoHighLevel sync.</EmptyState>
          </NoResults>
        }
      />
      <NewInquiryDialog open={newOpen} onClose={() => setNewOpen(false)} />
    </>
  );
}
