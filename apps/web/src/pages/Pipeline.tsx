import { PIPELINE_STAGE, type PipelineStageKey } from '@everthere/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState, type DragEvent } from 'react';
import { Link } from 'react-router';
import { BarList } from '../components/charts';
import { DateRangePicker, useDateRange } from '../components/DateRange';
import { NewOpportunityDialog, RecordPaymentDialog } from '../components/dialogs';
import { AgentSelect, Gate, labelOf } from '../components/domain';
import { FormDialog } from '../components/FormDialog';
import { Async, Badge, Button, Dialog, Drawer, Field, Input, KeyValue, PageHeader, Panel, Select, Tabs, useToast, cx, type Tone } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery } from '../lib/api';
import { fmtDateTime, fmtPercent, formatMoney } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Opp = {
  id: string;
  name: string;
  stageKey: PipelineStageKey;
  status: 'open' | 'won' | 'lost';
  valueMinor: number | null;
  customer: { id: string; name: string; doNotContact: boolean };
  assignedTo: { id: string; name: string } | null;
  stageEnteredAt: string;
  version: number;
  leadId: string | null;
  paymentStatus: 'paid' | 'partial' | 'pending' | 'none';
  paidMinor: number;
};
type Board = { pipeline: { id: string; name: string; stages: { key: PipelineStageKey; name: string }[] }; items: Opp[] };

const PAYMENT: Record<Opp['paymentStatus'], [Tone, string]> = { paid: ['success', 'Paid'], partial: ['warning', 'Partly paid'], pending: ['warning', 'Payment pending'], none: ['neutral', 'No payment'] };
const daysIn = (since: string) => Math.floor((Date.now() - new Date(since).getTime()) / 864e5);

export function PipelinePage() {
  const [tab, setTab] = useState<'board' | 'analytics'>('board');
  const [newOpen, setNewOpen] = useState(false);
  return (
    <>
      <PageHeader
        title="Sales pipeline"
        description="Stage moves are validated on the server. Closing as won never creates a payment; payment status is shown separately."
        actions={
          <Gate any={['pipeline.edit']}>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setNewOpen(true)}>
              New opportunity
            </Button>
          </Gate>
        }
      />
      <Tabs tabs={[{ key: 'board', label: 'Board' }, { key: 'analytics', label: 'Stage conversion' }]} value={tab} onChange={setTab} />
      <div className="mt-3">{tab === 'board' ? <BoardView /> : <Analytics />}</div>
      <NewOpportunityDialog open={newOpen} onClose={() => setNewOpen(false)} />
    </>
  );
}

function BoardView() {
  const qc = useQueryClient();
  const toast = useToast();
  const [assignee, setAssignee] = useState('');
  const [status, setStatus] = useState('open');
  const [search, setSearch] = useState('');
  const key = `/opportunities${qs({ assignee, status, q: search })}`;
  const q = useApiQuery<Board>(key, { refetchInterval: 30_000 });
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [lostFor, setLostFor] = useState<Opp | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const canEdit = useCan('pipeline.edit');
  const move = useApiMutation((b: { opp: Opp; to: PipelineStageKey; lostReason?: string }) => api.post(`/opportunities/${b.opp.id}/move`, { stageKey: b.to, version: b.opp.version, lostReason: b.lostReason }), ['/opportunities', '/pipelines', '/dashboard', '/leads']);

  const doMove = (opp: Opp, to: PipelineStageKey, lostReason?: string) => {
    if (opp.stageKey === to) return;
    if (to === 'closed_lost' && !lostReason) return setLostFor(opp);
    // Optimistic: show the card in its new column, roll back if the server refuses.
    qc.setQueryData<Board>([key], (b) => b && { ...b, items: b.items.map((o) => (o.id === opp.id ? { ...o, stageKey: to } : o)) });
    move.mutate(
      { opp, to, lostReason },
      {
        onSuccess: () => toast(`Moved to ${labelOf(PIPELINE_STAGE, to)}`),
        onError: (e) => {
          qc.invalidateQueries({ queryKey: [key] });
          toast(e.details.reasons?.join(' ') ?? e.message, 'error');
        },
      },
    );
  };

  return (
    <>
      <div className="mb-3 flex flex-wrap gap-2">
        <Input type="search" aria-label="Search opportunities" placeholder="Opportunity or customer" value={search} onChange={(e) => setSearch(e.target.value)} className="w-56" />
        <Gate any={['leads.view_all']}>
          <AgentSelect aria-label="Owner" value={assignee} onChange={setAssignee} placeholder="All owners" className="w-48" />
        </Gate>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: 'open', label: 'Open' }, { value: 'all', label: 'All, including closed' }, { value: 'won', label: 'Won' }, { value: 'lost', label: 'Lost' }]} className="w-48" />
      </div>
      <Async q={q} rows={6}>
        {(board) => (
          <div className="-mx-4 overflow-x-auto px-4 pb-2 lg:-mx-6 lg:px-6">
            <div className="flex min-w-max gap-2">
              {board.pipeline.stages
                .filter((s) => status !== 'open' || (s.key !== 'closed_won' && s.key !== 'closed_lost'))
                .map((stage) => {
                  const cards = board.items.filter((o) => o.stageKey === stage.key);
                  const total = cards.reduce((s, o) => s + (o.valueMinor ?? 0), 0);
                  return (
                    <section
                      key={stage.key}
                      aria-label={stage.name}
                      onDragOver={(e: DragEvent) => {
                        if (!dragging) return;
                        e.preventDefault();
                        setOver(stage.key);
                      }}
                      onDragLeave={() => setOver((o) => (o === stage.key ? null : o))}
                      onDrop={(e) => {
                        e.preventDefault();
                        const opp = board.items.find((o) => o.id === dragging);
                        setDragging(null);
                        setOver(null);
                        if (opp) doMove(opp, stage.key);
                      }}
                      className={cx('flex w-64 shrink-0 flex-col rounded-md border bg-subtle/50', over === stage.key ? 'border-primary' : 'border-line')}
                    >
                      <header className="flex items-center justify-between border-b border-line px-2.5 py-2">
                        <h2 className="truncate text-xs font-semibold">{stage.name}</h2>
                        <span className="text-2xs text-muted num">
                          {cards.length} · {formatMoney(total)}
                        </span>
                      </header>
                      <ul className="flex min-h-24 flex-col gap-1.5 p-1.5">
                        {cards.map((o) => {
                          const age = daysIn(o.stageEnteredAt);
                          return (
                            <li
                              key={o.id}
                              draggable={canEdit}
                              onDragStart={(e) => {
                                e.dataTransfer.effectAllowed = 'move';
                                setDragging(o.id);
                              }}
                              onDragEnd={() => setDragging(null)}
                              className={cx('rounded border border-line bg-surface p-2 text-sm', canEdit && 'cursor-grab active:cursor-grabbing', dragging === o.id && 'opacity-50')}
                            >
                              <button type="button" onClick={() => setOpen(o.id)} className="block w-full text-left">
                                <p className="truncate font-medium">{o.name}</p>
                                <p className="truncate text-xs text-muted">
                                  {o.customer.name}
                                  {o.customer.doNotContact && ' · DNC'}
                                </p>
                              </button>
                              <div className="mt-1.5 flex items-center justify-between gap-1">
                                <span className="text-xs font-medium num">{o.valueMinor == null ? 'No value' : formatMoney(o.valueMinor)}</span>
                                <span className={cx('text-2xs num', age > 14 ? 'text-error-fg' : age > 7 ? 'text-warning-fg' : 'text-muted')} title="Days in this stage">
                                  {age}d
                                </span>
                              </div>
                              <div className="mt-1 flex items-center justify-between gap-1">
                                <span className="truncate text-2xs text-muted">{o.assignedTo?.name ?? 'Unassigned'}</span>
                                {(o.status === 'won' || o.paymentStatus !== 'none') && <Badge tone={PAYMENT[o.paymentStatus][0]}>{PAYMENT[o.paymentStatus][1]}</Badge>}
                              </div>
                              {canEdit && (
                                <Select
                                  aria-label={`Move ${o.name} to stage`}
                                  value=""
                                  onChange={(e) => e.target.value && doMove(o, e.target.value as PipelineStageKey)}
                                  placeholder="Move to…"
                                  options={board.pipeline.stages.filter((s) => s.key !== o.stageKey).map((s) => ({ value: s.key, label: s.name }))}
                                  className="mt-1.5 h-7 text-xs"
                                />
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  );
                })}
            </div>
          </div>
        )}
      </Async>
      <LostReasonDialog opp={lostFor} onClose={() => setLostFor(null)} onSubmit={(reason) => lostFor && doMove(lostFor, 'closed_lost', reason)} />
      {open && <OpportunityDrawer id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function LostReasonDialog({ opp, onClose, onSubmit }: { opp: Opp | null; onClose: () => void; onSubmit: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  const COMMON = ['Chose another provider', 'Price', 'Fixed it themselves', 'No longer needed', 'Could not reach customer'];
  return (
    <Dialog
      open={!!opp}
      onClose={onClose}
      title="Why was this sale lost?"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!reason.trim()}
            onClick={() => {
              onSubmit(reason.trim());
              setReason('');
              onClose();
            }}
          >
            Close as lost
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-1.5">
          {COMMON.map((r) => (
            <Button key={r} size="sm" variant={reason === r ? 'primary' : 'secondary'} onClick={() => setReason(r)}>
              {r}
            </Button>
          ))}
        </div>
        <Field label="Reason" required>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

type OppDetail = Opp & {
  customer: { id: string; firstName: string; lastName: string };
  assignedToId: string | null;
  lostReason: string | null;
  history: { id: string; fromStage: string | null; toStage: string; source: string; note: string | null; changedAt: string }[];
  payments: { id: string; amountMinor: number; status: string; verificationSource: string; paidAt: string | null }[];
  requirements: { valueMinor: number | null; eligible: boolean; hasAppointment: boolean; hasCompletedConsultation: boolean };
};

function OpportunityDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { workspace } = useMe();
  const q = useApiQuery<OppDetail>(`/opportunities/${id}`);
  const [edit, setEdit] = useState(false);
  const [pay, setPay] = useState(false);
  return (
    <Drawer open onClose={onClose} title={q.data?.name ?? 'Opportunity'}>
      <Async q={q}>
        {(o) => (
          <div className="flex flex-col gap-5">
            <KeyValue
              items={[
                ['Customer', <Link key="c" to={`/customers/${o.customer.id}`} className="text-primary hover:underline">{o.customer.firstName} {o.customer.lastName}</Link>],
                ['Stage', labelOf(PIPELINE_STAGE, o.stageKey)],
                ['Value', o.valueMinor == null ? 'Not set' : formatMoney(o.valueMinor)],
                ['Verified payments', formatMoney(o.payments.filter((p) => ['paid', 'partially_refunded'].includes(p.status)).reduce((s, p) => s + p.amountMinor, 0))],
                ['Lost reason', o.lostReason ?? '—'],
              ]}
            />
            <section>
              <h3 className="mb-1.5">Stage requirements</h3>
              <ul className="text-sm">
                {[
                  ['Contact eligibility passed', o.requirements.eligible],
                  ['Appointment booked', o.requirements.hasAppointment],
                  ['Consultation completed', o.requirements.hasCompletedConsultation],
                  ['Value set', (o.requirements.valueMinor ?? 0) > 0],
                ].map(([label, ok]) => (
                  <li key={String(label)} className={ok ? '' : 'text-muted'}>
                    {ok ? '✓' : '○'} {label}
                  </li>
                ))}
              </ul>
            </section>
            <div className="flex gap-2">
              <Gate any={['pipeline.edit']}>
                <Button onClick={() => setEdit(true)}>Edit</Button>
              </Gate>
              <Gate any={['payments.edit']}>
                <Button onClick={() => setPay(true)}>Record payment</Button>
              </Gate>
            </div>
            <section>
              <h3 className="mb-1.5">History</h3>
              <ol className="flex flex-col gap-1.5 text-sm">
                {o.history.map((h) => (
                  <li key={h.id}>
                    {h.fromStage ? `${labelOf(PIPELINE_STAGE, h.fromStage)} → ` : ''}
                    {labelOf(PIPELINE_STAGE, h.toStage)}
                    <span className="text-xs text-muted">
                      {' '}
                      · {fmtDateTime(h.changedAt, workspace.timezone)} · {h.source === 'ghl' ? 'GoHighLevel' : h.source}
                    </span>
                    {h.note && <p className="text-xs text-warning-fg">{h.note}</p>}
                  </li>
                ))}
              </ol>
            </section>
            <FormDialog
              open={edit}
              onClose={() => setEdit(false)}
              title="Edit opportunity"
              fields={[
                { name: 'name', label: 'Name', required: true },
                { name: 'valueMinor', label: 'Expected value (USD)', type: 'money' },
                { name: 'assignedToId', label: 'Owner', type: 'agent' },
              ]}
              initial={{ name: o.name, valueMinor: o.valueMinor == null ? '' : (o.valueMinor / 100).toFixed(2), assignedToId: o.assignedToId ?? '' }}
              submit={(b) => api.patch(`/opportunities/${o.id}`, { ...b, valueMinor: b.valueMinor ?? null, assignedToId: b.assignedToId ?? null, version: o.version })}
              invalidates={['/opportunities']}
            />
            <RecordPaymentDialog open={pay} onClose={() => setPay(false)} customerId={o.customer.id} opportunityId={o.id} />
          </div>
        )}
      </Async>
    </Drawer>
  );
}

function Analytics() {
  const range = useDateRange('30d');
  const q = useApiQuery<{ cohort: number; stages: { key: string; reached: number; rate: number | null }[]; lostReasons: { reason: string; count: number }[] }>(`/pipelines/analytics${qs({ from: range.from, to: range.to })}`);
  return (
    <div className="flex flex-col gap-3">
      <DateRangePicker range={range} />
      <Async q={q}>
        {(a) => (
          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title={`Stage reached by opportunities created in the period (${a.cohort})`}>
              <BarList items={a.stages.map((s) => ({ key: s.key, label: labelOf(PIPELINE_STAGE, s.key), value: s.reached }))} format={(v) => `${v} · ${fmtPercent(a.cohort ? v / a.cohort : null)}`} empty="No opportunities created in this period" />
            </Panel>
            <Panel title="Lost-sale reasons">
              <BarList items={a.lostReasons.map((l) => ({ key: l.reason, label: l.reason, value: l.count }))} empty="No lost sales in this period" />
            </Panel>
          </div>
        )}
      </Async>
    </div>
  );
}
