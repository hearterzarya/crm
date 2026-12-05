import { formatMoney, PAYMENT_STATUS, PAYMENT_VERIFICATION } from '@everthere/shared';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { MetricGrid, Metric } from '../components/charts';
import { DataTable, NoResults, useListState, type Column } from '../components/DataTable';
import { DateRangePicker, useDateRange } from '../components/DateRange';
import { RecordPaymentDialog } from '../components/dialogs';
import { Gate, labelOf, options } from '../components/domain';
import { FormDialog, nowLocal } from '../components/FormDialog';
import { Button, Drawer, EmptyState, KeyValue, PageHeader, Select, StatusBadge, type Tone } from '../components/ui';
import { api, qs, useApiQuery, type Page } from '../lib/api';
import { fmtDate, fmtDateTime } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Refund = { id: string; kind: 'refund' | 'chargeback'; amountMinor: number; reason: string; externalRef: string | null; occurredAt: string };
type Payment = {
  id: string;
  customerId: string;
  customerName: string;
  serviceName: string;
  amountMinor: number;
  currency: string;
  status: string;
  paidAt: string | null;
  processor: string;
  externalTransactionId: string;
  verificationSource: string;
  verificationNote: string;
  createdAt: string;
  refunds: Refund[];
};

const TONE: Record<string, Tone> = { paid: 'success', authorized: 'primary', pending: 'warning', failed: 'error', refunded: 'neutral', partially_refunded: 'warning', disputed: 'error' };
const refunded = (p: Payment) => p.refunds.reduce((s, r) => s + r.amountMinor, 0);

export function PaymentsPage() {
  const { workspace } = useMe();
  const range = useDateRange('30d');
  const list = useListState();
  const [recording, setRecording] = useState(false);
  const open = list.get('open');
  const q = useApiQuery<Page<Payment>>(`/payments${qs({ status: list.get('status'), from: range.from, to: range.to, page: list.page, pageSize: 100 })}`);
  const items = q.data?.items ?? [];
  // Summary of the rows loaded for this period; the Reports page has the authoritative revenue figures.
  const collected = items.filter((p) => ['paid', 'partially_refunded', 'refunded', 'disputed'].includes(p.status)).reduce((s, p) => s + p.amountMinor, 0);
  const returned = items.reduce((s, p) => s + refunded(p), 0);
  const columns: Column<Payment>[] = [
    { key: 'date', header: 'Date', render: (p) => fmtDate(p.paidAt ?? p.createdAt, workspace.timezone) },
    { key: 'customer', header: 'Customer', render: (p) => <Link to={`/customers/${p.customerId}`} onClick={(e) => e.stopPropagation()} className="font-medium hover:underline">{p.customerName}</Link> },
    { key: 'service', header: 'Service', render: (p) => p.serviceName },
    { key: 'amount', header: 'Amount', align: 'right', render: (p) => formatMoney(p.amountMinor, p.currency) },
    { key: 'refunded', header: 'Refunded', align: 'right', render: (p) => (refunded(p) ? <span className="text-error-fg">−{formatMoney(refunded(p), p.currency)}</span> : '—') },
    { key: 'status', header: 'Status', render: (p) => <StatusBadge tone={TONE[p.status] ?? 'neutral'}>{labelOf(PAYMENT_STATUS, p.status)}</StatusBadge> },
    { key: 'verified', header: 'Verified via', render: (p) => labelOf(PAYMENT_VERIFICATION, p.verificationSource) },
    { key: 'processor', header: 'Processor', optional: true, render: (p) => p.processor },
  ];
  return (
    <>
      <PageHeader
        title="Payments"
        description="Only payments verified against the processor or GoHighLevel are recorded. A closed sale never creates a payment by itself."
        actions={
          <Gate any={['payments.edit']}>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setRecording(true)}>
              Record payment
            </Button>
          </Gate>
        }
      />
      <div className="mb-3 flex flex-wrap gap-2">
        <DateRangePicker range={range} />
        <Select aria-label="Status" value={list.get('status')} onChange={(e) => list.set({ status: e.target.value })} placeholder="Any status" options={options(PAYMENT_STATUS)} className="w-44" />
      </div>
      {q.data && q.data.total <= q.data.pageSize && (
        <MetricGrid className="mb-3 grid-cols-3">
          <Metric label="Collected (recorded in period)" value={formatMoney(collected)} />
          <Metric label="Refunds and chargebacks" value={formatMoney(returned)} tone={returned ? 'warning' : undefined} />
          <Metric label="Net" value={formatMoney(collected - returned)} />
        </MetricGrid>
      )}
      <DataTable
        label="Payments"
        storageKey="payments"
        columns={columns}
        rows={q.data?.items}
        total={q.data?.total}
        page={list.page}
        pageSize={100}
        onPage={(p) => list.set({ page: String(p) }, false)}
        onRowClick={(p) => list.set({ open: p.id }, false)}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={
          <NoResults filtered={!!list.get('status')}>
            <EmptyState title="No payments in this period" />
          </NoResults>
        }
      />
      <RecordPaymentDialog open={recording} onClose={() => setRecording(false)} />
      {open && items.find((p) => p.id === open) && <PaymentDrawer p={items.find((p) => p.id === open)!} onClose={() => list.set({ open: null }, false)} />}
    </>
  );
}

function PaymentDrawer({ p, onClose }: { p: Payment; onClose: () => void }) {
  const { workspace } = useMe();
  const canEdit = useCan('payments.edit');
  const [dialog, setDialog] = useState<'status' | 'refund' | null>(null);
  const remaining = p.amountMinor - refunded(p);
  const refundable = ['paid', 'partially_refunded', 'disputed'].includes(p.status) && remaining > 0;
  return (
    <Drawer open onClose={onClose} title={`${p.serviceName} · ${formatMoney(p.amountMinor, p.currency)}`}>
      <div className="flex flex-col gap-5">
        <KeyValue
          items={[
            ['Customer', <Link key="c" to={`/customers/${p.customerId}`} className="text-primary hover:underline">{p.customerName}</Link>],
            ['Status', <StatusBadge key="s" tone={TONE[p.status] ?? 'neutral'}>{labelOf(PAYMENT_STATUS, p.status)}</StatusBadge>],
            ['Paid at', fmtDateTime(p.paidAt, workspace.timezone)],
            ['Processor', p.processor],
            ['Transaction ID', <code key="t" className="text-xs">{p.externalTransactionId}</code>],
            ['Verified via', labelOf(PAYMENT_VERIFICATION, p.verificationSource)],
            ['Evidence', <span key="e" className="whitespace-pre-wrap">{p.verificationNote}</span>],
          ]}
        />
        {canEdit && (
          <div className="flex gap-2">
            {p.refunds.length === 0 && <Button onClick={() => setDialog('status')}>Change status</Button>}
            {refundable && <Button onClick={() => setDialog('refund')}>Record refund or chargeback</Button>}
          </div>
        )}
        <section>
          <h3 className="mb-1.5">Refunds and chargebacks</h3>
          {p.refunds.length === 0 ? (
            <p className="text-sm text-muted">None</p>
          ) : (
            <ul className="flex flex-col gap-1.5 text-sm">
              {p.refunds.map((r) => (
                <li key={r.id}>
                  <span className="font-medium">{r.kind === 'refund' ? 'Refund' : 'Chargeback'}</span> {formatMoney(r.amountMinor, p.currency)} · {fmtDate(r.occurredAt, workspace.timezone)}
                  <p className="text-xs text-muted">
                    {r.reason}
                    {r.externalRef && ` · ${r.externalRef}`}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <FormDialog
        open={dialog === 'status'}
        onClose={() => setDialog(null)}
        title="Change payment status"
        description="Only change the status after checking the processor. Your note is appended to the verification evidence."
        fields={[
          { name: 'status', label: 'Status', type: 'select', required: true, options: options(PAYMENT_STATUS).filter((o) => ['pending', 'authorized', 'paid', 'failed'].includes(o.value) && o.value !== p.status) },
          { name: 'paidAt', label: 'Paid at', type: 'datetime', when: (v) => v.status === 'paid' && !p.paidAt },
          { name: 'note', label: 'What you checked', type: 'textarea', required: true, wide: true },
        ]}
        submit={(b) => api.post(`/payments/${p.id}/status`, b)}
        invalidates={['/payments', '/dashboard', '/reports', '/customers', '/opportunities']}
      />
      <FormDialog
        open={dialog === 'refund'}
        onClose={() => setDialog(null)}
        title="Record refund or chargeback"
        description={`Up to ${formatMoney(remaining, p.currency)} can still be refunded. Record it after it has been issued in the processor.`}
        fields={[
          { name: 'kind', label: 'Type', type: 'select', required: true, options: [{ value: 'refund', label: 'Refund' }, { value: 'chargeback', label: 'Chargeback' }] },
          { name: 'amountMinor', label: 'Amount (USD)', type: 'money', required: true },
          { name: 'occurredAt', label: 'When', type: 'datetime', required: true },
          { name: 'externalRef', label: 'Processor reference' },
          { name: 'reason', label: 'Reason', type: 'textarea', required: true, wide: true },
        ]}
        initial={{ kind: 'refund', amountMinor: (remaining / 100).toFixed(2), occurredAt: nowLocal(workspace.timezone) }}
        submit={(b) => api.post(`/payments/${p.id}/refunds`, b)}
        invalidates={['/payments', '/dashboard', '/reports', '/customers']}
      />
    </Drawer>
  );
}
