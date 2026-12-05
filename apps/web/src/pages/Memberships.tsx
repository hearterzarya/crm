import { BILLING_INTERVAL, formatMoney, MEMBERSHIP_STATUS } from '@everthere/shared';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { DataTable, NoResults, useListState, type Column } from '../components/DataTable';
import { Gate, labelOf, options } from '../components/domain';
import { FormDialog, nowLocal } from '../components/FormDialog';
import { Async, Badge, Button, EmptyState, PageHeader, Panel, Select, StatusBadge, Tabs, useToast, type Tone } from '../components/ui';
import { api, qs, useApiQuery, type Page } from '../lib/api';
import { fmtDate, toLocalInput } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Plan = { id: string; name: string; kind: 'one_time_service' | 'membership'; billingInterval: string; priceMinor: number; currency: string; active: boolean };
type Membership = { id: string; customerId: string; customerName: string; plan: Plan; status: string; externalSubscriptionId: string | null; startsAt: string; renewsAt: string | null; expiresAt: string | null; cancelAtPeriodEnd: boolean };

const TONE: Record<string, Tone> = { active: 'success', pending: 'warning', past_due: 'error', cancelled: 'neutral', expired: 'neutral' };

export function MembershipsPage() {
  const [tab, setTab] = useState<'members' | 'plans'>('members');
  return (
    <>
      <PageHeader title="Memberships" description="Recurring support plans. Status changes here record what the billing system already shows; this page does not charge anyone." />
      <Tabs tabs={[{ key: 'members', label: 'Members' }, { key: 'plans', label: 'Plans and pricing' }]} value={tab} onChange={setTab} />
      <div className="mt-3">{tab === 'members' ? <Members /> : <Plans />}</div>
    </>
  );
}

function Members() {
  const { workspace } = useMe();
  const toast = useToast();
  const list = useListState();
  const canEdit = useCan('memberships.edit');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Membership | null>(null);
  const q = useApiQuery<Page<Membership>>(`/memberships${qs({ status: list.get('status'), renewing: list.get('renewing'), page: list.page })}`);
  const plans = (useApiQuery<Plan[]>('/service-plans').data ?? []).filter((p) => p.kind === 'membership' && p.active);
  const columns: Column<Membership>[] = [
    { key: 'customer', header: 'Customer', render: (m) => <Link to={`/customers/${m.customerId}`} onClick={(e) => e.stopPropagation()} className="font-medium hover:underline">{m.customerName}</Link> },
    { key: 'plan', header: 'Plan', render: (m) => m.plan.name },
    { key: 'price', header: 'Price', align: 'right', render: (m) => `${formatMoney(m.plan.priceMinor, m.plan.currency)} / ${m.plan.billingInterval === 'year' ? 'yr' : 'mo'}` },
    { key: 'status', header: 'Status', render: (m) => <StatusBadge tone={TONE[m.status] ?? 'neutral'}>{labelOf(MEMBERSHIP_STATUS, m.status)}</StatusBadge> },
    { key: 'renews', header: 'Renews', render: (m) => (m.cancelAtPeriodEnd ? <Badge tone="warning">Ends {fmtDate(m.renewsAt, workspace.timezone)}</Badge> : fmtDate(m.renewsAt, workspace.timezone)) },
    { key: 'since', header: 'Member since', render: (m) => fmtDate(m.startsAt, workspace.timezone) },
  ];
  return (
    <>
      <div className="mb-3 flex flex-wrap justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <Select aria-label="Status" value={list.get('status')} onChange={(e) => list.set({ status: e.target.value })} placeholder="Any status" options={options(MEMBERSHIP_STATUS)} className="w-40" />
          <Select aria-label="Renewal" value={list.get('renewing')} onChange={(e) => list.set({ renewing: e.target.value })} placeholder="Any renewal date" options={[{ value: '30d', label: 'Renewing in 30 days' }]} className="w-48" />
        </div>
        <Gate any={['memberships.edit']}>
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setAdding(true)} disabled={!plans.length} title={plans.length ? undefined : 'Create a membership plan first'}>
            Add membership
          </Button>
        </Gate>
      </div>
      <DataTable
        label="Memberships"
        storageKey="memberships"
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
          <NoResults filtered={!!(list.get('status') || list.get('renewing'))}>
            <EmptyState title="No memberships yet" />
          </NoResults>
        }
      />
      <FormDialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Add membership"
        description="Record a membership the customer has signed up for in the billing system."
        fields={[
          { name: 'customerId', label: 'Customer', type: 'customer', required: true, wide: true },
          { name: 'planId', label: 'Plan', type: 'select', required: true, options: plans.map((p) => ({ value: p.id, label: `${p.name} · ${formatMoney(p.priceMinor, p.currency)}` })) },
          { name: 'status', label: 'Status', type: 'select', required: true, options: options(MEMBERSHIP_STATUS) },
          { name: 'startsAt', label: 'Starts', type: 'datetime', required: true },
          { name: 'renewsAt', label: 'Renews', type: 'datetime' },
          { name: 'externalSubscriptionId', label: 'Billing subscription ID' },
        ]}
        initial={{ status: 'active', startsAt: nowLocal(workspace.timezone) }}
        submit={(b) => api.post('/memberships', b)}
        invalidates={['/memberships', '/customers', '/dashboard']}
        onDone={() => toast('Membership added')}
      />
      {editing && (
        <FormDialog
          open
          onClose={() => setEditing(null)}
          title={`${editing.customerName} · ${editing.plan.name}`}
          fields={[
            { name: 'status', label: 'Status', type: 'select', required: true, options: options(MEMBERSHIP_STATUS) },
            { name: 'renewsAt', label: 'Renews', type: 'datetime' },
            { name: 'expiresAt', label: 'Expires', type: 'datetime' },
            { name: 'cancelAtPeriodEnd', label: 'Cancels at the end of the current period', type: 'checkbox', wide: true },
          ]}
          initial={{
            status: editing.status,
            renewsAt: editing.renewsAt ? toLocalInput(editing.renewsAt, workspace.timezone) : '',
            expiresAt: editing.expiresAt ? toLocalInput(editing.expiresAt, workspace.timezone) : '',
            cancelAtPeriodEnd: editing.cancelAtPeriodEnd,
          }}
          submit={(b) => api.patch(`/memberships/${editing.id}`, { renewsAt: null, expiresAt: null, ...b })}
          invalidates={['/memberships', '/customers', '/dashboard']}
          onDone={() => toast('Membership updated')}
        />
      )}
    </>
  );
}

function Plans() {
  const toast = useToast();
  const q = useApiQuery<Plan[]>('/service-plans');
  const canEdit = useCan('memberships.edit');
  const [editing, setEditing] = useState<Plan | 'new' | null>(null);
  const plan = editing === 'new' ? null : editing;
  return (
    <Panel
      title="Approved pricing"
      bodyClass="p-0"
      actions={
        <Gate any={['memberships.edit']}>
          <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => setEditing('new')}>
            Add plan
          </Button>
        </Gate>
      }
    >
      <Async q={q}>
        {(plans) =>
          plans.length === 0 ? (
            <EmptyState title="No plans yet">Add the one-time services and memberships you sell, at their approved prices.</EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {plans.map((p) => (
                <li key={p.id} className="flex items-center gap-3 px-3 py-2.5 text-sm">
                  <span className="flex-1">
                    <span className="font-medium">{p.name}</span>
                    <span className="text-muted"> · {p.kind === 'membership' ? 'Membership' : 'One-time service'}</span>
                  </span>
                  <span className="num">
                    {formatMoney(p.priceMinor, p.currency)} {labelOf(BILLING_INTERVAL, p.billingInterval).toLowerCase()}
                  </span>
                  {!p.active && <Badge>Retired</Badge>}
                  {canEdit && (
                    <Button size="sm" variant="ghost" onClick={() => setEditing(p)}>
                      Edit
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )
        }
      </Async>
      {editing && (
        <FormDialog
          open
          onClose={() => setEditing(null)}
          title={plan ? `Edit ${plan.name}` : 'Add plan'}
          description="Price changes apply to new sales only; existing payments keep the amount that was collected."
          fields={[
            { name: 'name', label: 'Name', required: true, wide: true },
            { name: 'kind', label: 'Kind', type: 'select', required: true, options: [{ value: 'one_time_service', label: 'One-time service' }, { value: 'membership', label: 'Membership' }] },
            { name: 'billingInterval', label: 'Billing', type: 'select', required: true, options: options(BILLING_INTERVAL) },
            { name: 'priceMinor', label: 'Price (USD)', type: 'money', required: true },
            { name: 'active', label: 'Available for new sales', type: 'checkbox' },
          ]}
          initial={{ name: plan?.name ?? '', kind: plan?.kind ?? 'membership', billingInterval: plan?.billingInterval ?? 'month', priceMinor: plan ? (plan.priceMinor / 100).toFixed(2) : '', active: plan?.active ?? true }}
          submit={(b) => (plan ? api.patch(`/service-plans/${plan.id}`, b) : api.post('/service-plans', b))}
          invalidates={['/service-plans', '/memberships']}
          onDone={() => toast('Plan saved')}
        />
      )}
    </Panel>
  );
}
