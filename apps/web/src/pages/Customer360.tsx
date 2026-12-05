import { APPOINTMENT_STATUS, CALL_DISPOSITION, CHANNEL, CONSENT_PURPOSE, CONSENT_SOURCE, formatPhone, LEAD_ORIGIN, PAYMENT_STATUS, PIPELINE_STAGE, SERVICE_CATEGORY, SUPPRESSION_REASON, TASK_STATUS, TICKET_STATUS } from '@everthere/shared';
import { Ban, CalendarPlus, LifeBuoy, PhoneCall, Plus, ShieldCheck } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { BookAppointmentDialog, CallCheckDialog, LogCallDialog, NewOpportunityDialog, NewTaskDialog, NewTicketDialog, RecordPaymentDialog } from '../components/dialogs';
import { EligibilityChecks, Gate, labelOf, LeadStatusBadge, options, ScoreBadge, type Eligibility } from '../components/domain';
import { FormDialog } from '../components/FormDialog';
import { Async, Badge, Button, ConfirmDialog, EmptyState, Panel, StatusBadge, Tabs, Textarea, useToast } from '../components/ui';
import { api, useApiMutation, useApiQuery } from '../lib/api';
import { fmtDate, fmtDateTime, fmtRelative, formatMoney, humanize } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Customer = {
  id: string;
  firstName: string;
  lastName: string;
  state: string | null;
  timezone: string | null;
  preferredChannel: string;
  doNotContact: boolean;
  tags: string[];
  createdAt: string;
  version: number;
  contactMethods: { id: string; type: string; value: string; masked: boolean; isPrimary: boolean; verified: boolean }[];
  consents: { id: string; channel: string; purpose: string; status: string; source: string; evidence: string; capturedAt: string }[];
  suppressions: { id: string; scope: string; value: string | null; reason: string; note: string; createdAt: string; liftedAt: string | null; liftReason: string | null }[];
  leads: { id: string; status: string; requestedService: string; origin: string; score: number | null; scoreBand: string | null; createdAt: string; assignedTo: { name: string } | null; source: { name: string } | null }[];
  opportunities: { id: string; name: string; stageKey: string; status: string; valueMinor: number | null; createdAt: string }[];
  calls: { id: string; direction: string; disposition: string; startedAt: string; durationSec: number | null; notes: string; agentId: string | null; flagged?: boolean }[];
  appointments: { id: string; title: string; startsAt: string; endsAt: string; status: string; timezone: string; agentId: string }[];
  tasks: { id: string; title: string; status: string; dueAt: string | null; assigneeId: string | null }[];
  tickets: { id: string; number: number; issueSummary: string; status: string; createdAt: string }[];
  payments?: { id: string; serviceName: string; amountMinor: number; status: string; paidAt: string | null; processor: string; refunds: { amountMinor: number }[] }[];
  memberships?: { id: string; status: string; renewsAt: string | null; plan: { name: string; priceMinor: number; billingInterval: string } }[];
  notes: { id: string; body: string; authorId: string; createdAt: string }[];
  users: { id: string; name: string }[];
  ghl: { entityType: string; remoteId: string; lastSyncedAt: string | null }[];
  eligibility: { phone: Eligibility; email: Eligibility };
};
type TimelineItem = { id: string; at: string; type: string; actor: string; source: string; changes: Record<string, unknown> | null };

type TabKey = 'timeline' | 'leads' | 'sales' | 'calls' | 'appointments' | 'tasks' | 'tickets' | 'payments' | 'notes';
type Modal = null | 'call' | 'log' | 'appt' | 'task' | 'ticket' | 'opp' | 'pay' | 'edit' | 'contact' | 'consent' | 'optout' | 'anonymize';

export function Customer360Page() {
  const { id = '' } = useParams();
  const q = useApiQuery<Customer>(`/customers/${id}`);
  return <Async q={q} rows={12}>{(c) => <CustomerView c={c} />}</Async>;
}

function CustomerView({ c }: { c: Customer }) {
  const { workspace } = useMe();
  const tz = c.timezone ?? workspace.timezone;
  const toast = useToast();
  const navigate = useNavigate();
  const [tab, setTab] = useState<TabKey>('timeline');
  const [modal, setModal] = useState<Modal>(null);
  const close = () => setModal(null);
  const userName = (uid: string | null) => c.users.find((u) => u.id === uid)?.name ?? '—';
  const optOut = useApiMutation((note: string) => api.post(`/customers/${c.id}/opt-out`, { note }), ['/customers', '/leads', '/dashboard']);
  const anonymize = useApiMutation(() => api.post(`/customers/${c.id}/anonymize`, { confirm: 'ANONYMIZE' }), ['/customers', '/leads']);
  const verify = useApiMutation((methodId: string) => api.post(`/customers/${c.id}/contact-methods/${methodId}/verify`), ['/customers']);
  const [optNote, setOptNote] = useState('');
  const canPayments = useCan('payments.view');
  const activeSuppressions = c.suppressions.filter((s) => !s.liftedAt);
  const ghlContact = c.ghl.find((m) => m.entityType === 'customer');

  const tabs: { key: TabKey; label: string }[] = [
    { key: 'timeline', label: 'Timeline' },
    { key: 'leads', label: `Inquiries (${c.leads.length})` },
    { key: 'sales', label: `Opportunities (${c.opportunities.length})` },
    { key: 'calls', label: `Calls (${c.calls.length})` },
    { key: 'appointments', label: `Appointments (${c.appointments.length})` },
    { key: 'tasks', label: `Tasks (${c.tasks.length})` },
    { key: 'tickets', label: `Tickets (${c.tickets.length})` },
    ...(canPayments ? [{ key: 'payments' as const, label: `Payments (${c.payments?.length ?? 0})` }] : []),
    { key: 'notes', label: `Notes (${c.notes.length})` },
  ];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs text-muted">
            <Link to="/customers" className="hover:underline">
              Customers
            </Link>{' '}
            /
          </p>
          <h1 className="flex flex-wrap items-center gap-2">
            {c.firstName} {c.lastName}
            {c.doNotContact && <Badge tone="error">Do not contact</Badge>}
            {c.memberships?.some((m) => m.status === 'active') && <Badge tone="success">Member</Badge>}
          </h1>
          <p className="mt-0.5 text-sm text-muted">
            {c.state ?? 'State unknown'} · {c.timezone ?? 'Time zone unknown'} · Customer since {fmtDate(c.createdAt, workspace.timezone)}
            {ghlContact && ` · GoHighLevel contact ${ghlContact.remoteId}`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Gate any={['calls.log']}>
            <Button variant="primary" icon={<PhoneCall className="size-4" />} onClick={() => setModal('call')}>
              Call
            </Button>
            <Button onClick={() => setModal('log')}>Log call</Button>
          </Gate>
          <Gate any={['appointments.edit']}>
            <Button icon={<CalendarPlus className="size-4" />} onClick={() => setModal('appt')}>
              Book
            </Button>
          </Gate>
          <Gate any={['tickets.edit']}>
            <Button icon={<LifeBuoy className="size-4" />} onClick={() => setModal('ticket')}>
              Ticket
            </Button>
          </Gate>
          <Gate any={['suppression.add']}>
            {!c.doNotContact && (
              <Button variant="ghost" className="text-error-fg" icon={<Ban className="size-4" />} onClick={() => setModal('optout')}>
                Opt out
              </Button>
            )}
          </Gate>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-[22rem_1fr]">
        <div className="flex flex-col gap-4">
          <Panel title="Communication eligibility">
            <div className="flex flex-col gap-4">
              <EligibilityChecks title="Phone, right now" e={c.eligibility.phone} />
              <EligibilityChecks title="Email" e={c.eligibility.email} />
            </div>
          </Panel>
          <Panel
            title="Contact details"
            actions={
              <Gate any={['customers.edit']}>
                <Button size="sm" variant="ghost" onClick={() => setModal('edit')}>
                  Edit
                </Button>
                <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setModal('contact')}>
                  Add
                </Button>
              </Gate>
            }
            bodyClass="p-0"
          >
            {c.contactMethods.length === 0 ? (
              <EmptyState title="No contact methods" />
            ) : (
              <ul className="divide-y divide-line text-sm">
                {c.contactMethods.map((m) => (
                  <li key={m.id} className="flex items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <p className="truncate num">{m.type === 'phone' ? formatPhone(m.value) : m.value}</p>
                      <p className="text-xs text-muted">
                        {humanize(m.type)}
                        {m.isPrimary && ' · primary'}
                        {m.masked && ' · masked for your role'}
                      </p>
                    </div>
                    {m.verified ? (
                      <StatusBadge tone="success">Verified</StatusBadge>
                    ) : (
                      <Gate any={['customers.edit']}>
                        <Button size="sm" icon={<ShieldCheck className="size-3.5" />} loading={verify.isPending && verify.variables === m.id} onClick={() => verify.mutate(m.id, { onSuccess: () => toast('Marked as verified') })}>
                          Verify
                        </Button>
                      </Gate>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel
            title="Consent history"
            actions={
              <Gate any={['consent.record']}>
                <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setModal('consent')}>
                  Record
                </Button>
              </Gate>
            }
            bodyClass="p-0"
          >
            {c.consents.length === 0 ? (
              <EmptyState title="No consent on record">Without consent the customer cannot be contacted.</EmptyState>
            ) : (
              <ul className="divide-y divide-line text-sm">
                {c.consents.map((x) => (
                  <li key={x.id} className="px-3 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <span>
                        {labelOf(CHANNEL, x.channel)} · {labelOf(CONSENT_PURPOSE, x.purpose)}
                      </span>
                      <StatusBadge tone={x.status === 'granted' ? 'success' : 'error'}>{humanize(x.status)}</StatusBadge>
                    </div>
                    <p className="text-xs text-muted">
                      {labelOf(CONSENT_SOURCE, x.source)} · {fmtDateTime(x.capturedAt, workspace.timezone)}
                    </p>
                    <p className="mt-0.5 text-xs break-words">{x.evidence}</p>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          {activeSuppressions.length > 0 && (
            <Panel title="Active restrictions" bodyClass="p-0">
              <ul className="divide-y divide-line text-sm">
                {activeSuppressions.map((s) => (
                  <li key={s.id} className="px-3 py-2">
                    <p>
                      {labelOf(SUPPRESSION_REASON, s.reason)} · {s.scope === 'customer' ? 'all channels' : `${s.scope} ${s.value ?? ''}`}
                    </p>
                    <p className="text-xs text-muted">
                      Since {fmtDate(s.createdAt, workspace.timezone)}
                      {s.note && ` · ${s.note}`}
                    </p>
                  </li>
                ))}
              </ul>
              <p className="border-t border-line px-3 py-2 text-xs text-muted">
                Restrictions can only be lifted by an administrator on the{' '}
                <Link to="/settings?tab=suppressions" className="text-primary hover:underline">
                  suppression list
                </Link>
                .
              </p>
            </Panel>
          )}
          <Gate any={['customers.delete']}>
            <Button variant="ghost" size="sm" className="self-start text-error-fg" onClick={() => setModal('anonymize')}>
              Anonymize this customer…
            </Button>
          </Gate>
        </div>

        <div className="min-w-0">
          <Tabs tabs={tabs} value={tab} onChange={setTab} />
          <div className="mt-3">
            {tab === 'timeline' && <Timeline customerId={c.id} />}
            {tab === 'leads' && (
              <SimpleList
                empty="No inquiries"
                rows={c.leads.map((l) => [
                  <span key="s" className="flex items-center gap-2">
                    <LeadStatusBadge status={l.status} /> {labelOf(SERVICE_CATEGORY, l.requestedService)}
                  </span>,
                  <ScoreBadge key="sc" score={l.score} band={l.scoreBand} />,
                  <span key="o" className="text-muted">
                    {l.source?.name ?? labelOf(LEAD_ORIGIN, l.origin)} · {l.assignedTo?.name ?? 'Unassigned'}
                  </span>,
                  <span key="d" className="text-muted num">
                    {fmtDate(l.createdAt, workspace.timezone)}
                  </span>,
                ])}
                action={<Link to={`/leads?q=${encodeURIComponent(c.lastName || c.firstName)}`} className="text-xs text-primary hover:underline">Open in leads</Link>}
              />
            )}
            {tab === 'sales' && (
              <SimpleList
                empty="No opportunities"
                action={
                  <Gate any={['pipeline.edit']}>
                    <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => setModal('opp')}>
                      Opportunity
                    </Button>
                  </Gate>
                }
                rows={c.opportunities.map((o) => [
                  <span key="n" className="font-medium">{o.name}</span>,
                  <Badge key="s" tone={o.status === 'won' ? 'success' : o.status === 'lost' ? 'neutral' : 'primary'}>{labelOf(PIPELINE_STAGE, o.stageKey)}</Badge>,
                  <span key="v" className="num">{o.valueMinor == null ? 'No value set' : formatMoney(o.valueMinor)}</span>,
                  <span key="p" className="text-xs text-muted">{o.status === 'won' ? 'Payment status shown under Payments' : ''}</span>,
                ])}
              />
            )}
            {tab === 'calls' && (
              <SimpleList
                empty="No calls"
                action={
                  <Gate any={['calls.log']}>
                    <Button size="sm" onClick={() => setModal('log')}>
                      Log call
                    </Button>
                  </Gate>
                }
                rows={c.calls.map((x) => [
                  <span key="d">{labelOf(CALL_DISPOSITION, x.disposition)}</span>,
                  <span key="dir" className="text-muted">{humanize(x.direction)} · {userName(x.agentId)}</span>,
                  <span key="len" className="num text-muted">{x.durationSec != null ? `${Math.round(x.durationSec / 60)} min` : '—'}</span>,
                  <span key="t" className="text-muted num">{fmtDateTime(x.startedAt, tz)}</span>,
                ])}
              />
            )}
            {tab === 'appointments' && (
              <SimpleList
                empty="No appointments"
                action={
                  <Gate any={['appointments.edit']}>
                    <Button size="sm" onClick={() => setModal('appt')}>
                      Book
                    </Button>
                  </Gate>
                }
                rows={c.appointments.map((a) => [
                  <span key="t" className="font-medium">{a.title}</span>,
                  <Badge key="s" tone={a.status === 'completed' ? 'success' : a.status === 'cancelled' || a.status === 'no_show' ? 'neutral' : 'primary'}>{labelOf(APPOINTMENT_STATUS, a.status)}</Badge>,
                  <span key="a" className="text-muted">{userName(a.agentId)}</span>,
                  <span key="w" className="text-muted num">{fmtDateTime(a.startsAt, a.timezone)} ({a.timezone.split('/')[1]?.replace('_', ' ')})</span>,
                ])}
              />
            )}
            {tab === 'tasks' && (
              <SimpleList
                empty="No tasks"
                action={
                  <Gate any={['tasks.edit']}>
                    <Button size="sm" onClick={() => setModal('task')}>
                      New task
                    </Button>
                  </Gate>
                }
                rows={c.tasks.map((t) => [
                  <span key="t">{t.title}</span>,
                  <Badge key="s">{labelOf(TASK_STATUS, t.status)}</Badge>,
                  <span key="a" className="text-muted">{userName(t.assigneeId)}</span>,
                  <span key="d" className="text-muted num">{t.dueAt ? fmtDateTime(t.dueAt, workspace.timezone) : 'No due date'}</span>,
                ])}
              />
            )}
            {tab === 'tickets' && (
              <SimpleList
                empty="No tickets"
                action={
                  <Gate any={['tickets.edit']}>
                    <Button size="sm" onClick={() => setModal('ticket')}>
                      New ticket
                    </Button>
                  </Gate>
                }
                rows={c.tickets.map((t) => [
                  <Link key="n" to={`/tickets?open=${t.id}`} className="font-medium hover:underline num">
                    #{t.number}
                  </Link>,
                  <span key="s">{t.issueSummary}</span>,
                  <Badge key="st">{labelOf(TICKET_STATUS, t.status)}</Badge>,
                  <span key="d" className="text-muted num">{fmtDate(t.createdAt, workspace.timezone)}</span>,
                ])}
              />
            )}
            {tab === 'payments' && (
              <SimpleList
                empty="No payments recorded"
                action={
                  <Gate any={['payments.edit']}>
                    <Button size="sm" onClick={() => setModal('pay')}>
                      Record payment
                    </Button>
                  </Gate>
                }
                rows={(c.payments ?? []).map((p) => [
                  <span key="n">{p.serviceName}</span>,
                  <span key="a" className="num">{formatMoney(p.amountMinor)}{p.refunds.length > 0 && <span className="text-muted"> (−{formatMoney(p.refunds.reduce((s, r) => s + r.amountMinor, 0))})</span>}</span>,
                  <Badge key="s" tone={p.status === 'paid' ? 'success' : p.status === 'failed' ? 'error' : 'neutral'}>{labelOf(PAYMENT_STATUS, p.status)}</Badge>,
                  <span key="d" className="text-muted num">{p.paidAt ? fmtDate(p.paidAt, workspace.timezone) : '—'} · {p.processor}</span>,
                ])}
              />
            )}
            {tab === 'notes' && <Notes c={c} userName={userName} />}
          </div>
        </div>
      </div>

      <CallCheckDialog open={modal === 'call'} onClose={close} customerId={c.id} leadId={c.leads[0]?.id} />
      <LogCallDialog open={modal === 'log'} onClose={close} customerId={c.id} leadId={c.leads[0]?.id} />
      <BookAppointmentDialog open={modal === 'appt'} onClose={close} customerId={c.id} leadId={c.leads[0]?.id} timezone={c.timezone} />
      <NewTaskDialog open={modal === 'task'} onClose={close} customerId={c.id} />
      <NewTicketDialog open={modal === 'ticket'} onClose={close} customerId={c.id} />
      <NewOpportunityDialog open={modal === 'opp'} onClose={close} customerId={c.id} leadId={c.leads[0]?.id} />
      <RecordPaymentDialog open={modal === 'pay'} onClose={close} customerId={c.id} />
      <FormDialog
        open={modal === 'edit'}
        onClose={close}
        title="Edit customer"
        fields={[
          { name: 'firstName', label: 'First name', required: true },
          { name: 'lastName', label: 'Last name' },
          { name: 'state', label: 'State (2 letters)' },
          { name: 'timezone', label: 'Time zone (IANA)', hint: 'e.g. America/Chicago' },
          { name: 'preferredChannel', label: 'Preferred channel', type: 'select', options: options(CHANNEL), required: true },
        ]}
        initial={{ firstName: c.firstName, lastName: c.lastName, state: c.state ?? '', timezone: c.timezone ?? '', preferredChannel: c.preferredChannel }}
        submit={(b) => api.patch(`/customers/${c.id}`, { ...b, version: c.version })}
        invalidates={['/customers', '/leads']}
        onDone={() => toast('Customer updated')}
      />
      <FormDialog
        open={modal === 'contact'}
        onClose={close}
        title="Add contact method"
        fields={[
          { name: 'type', label: 'Type', type: 'select', required: true, options: [{ value: 'phone', label: 'Phone' }, { value: 'email', label: 'Email' }] },
          { name: 'value', label: 'Phone number or email', required: true },
          { name: 'isPrimary', label: 'Make primary', type: 'checkbox' },
        ]}
        initial={{ type: 'phone' }}
        submit={(b) => api.post(`/customers/${c.id}/contact-methods`, b)}
        invalidates={['/customers']}
        onDone={() => toast('Contact method added')}
      />
      <FormDialog
        open={modal === 'consent'}
        onClose={close}
        title="Record consent"
        description="Record only what the customer actually said or signed. Revocations take effect immediately."
        fields={[
          { name: 'status', label: 'Decision', type: 'select', required: true, options: [{ value: 'granted', label: 'Granted' }, { value: 'revoked', label: 'Revoked' }] },
          { name: 'channel', label: 'Channel', type: 'select', required: true, options: options(CHANNEL) },
          { name: 'purpose', label: 'Purpose', type: 'select', required: true, options: options(CONSENT_PURPOSE) },
          { name: 'source', label: 'Captured via', type: 'select', required: true, options: options(CONSENT_SOURCE).filter((o) => ['inbound_call', 'written', 'manual'].includes(o.value)) },
          { name: 'capturedAt', label: 'When', type: 'datetime', required: true },
          { name: 'evidence', label: 'Evidence', type: 'textarea', required: true, wide: true },
        ]}
        initial={{ status: 'granted', channel: 'phone', purpose: 'callback', source: 'inbound_call' }}
        submit={(b) => api.post(`/customers/${c.id}/consents`, b)}
        invalidates={['/customers', '/leads']}
        onDone={() => toast('Consent recorded')}
      />
      <ConfirmDialog
        open={modal === 'optout'}
        onClose={close}
        title="Opt this customer out"
        confirmLabel="Opt out"
        danger
        loading={optOut.isPending}
        error={optOut.error}
        onConfirm={() =>
          optOut.mutate(optNote, {
            onSuccess: () => {
              toast('Customer opted out on every channel');
              close();
            },
          })
        }
        body={
          <>
            <p>This immediately suppresses every phone number and email, revokes consent, cancels open callbacks and marks the contact Do Not Disturb in GoHighLevel. Only an administrator can lift it.</p>
            <Textarea aria-label="Note" placeholder="Optional note, e.g. what the customer said" value={optNote} onChange={(e) => setOptNote(e.target.value)} />
          </>
        }
      />
      <ConfirmDialog
        open={modal === 'anonymize'}
        onClose={close}
        title="Anonymize customer"
        confirmLabel="Anonymize permanently"
        danger
        phrase="ANONYMIZE"
        loading={anonymize.isPending}
        error={anonymize.error}
        onConfirm={() =>
          anonymize.mutate(undefined, {
            onSuccess: () => {
              toast('Customer anonymized');
              navigate('/customers');
            },
          })
        }
        body={<p>Removes the name and contact details and keeps financial and audit records with no personal data. Suppression entries remain so the person is never contacted again. This cannot be undone.</p>}
      />
    </div>
  );
}

function SimpleList({ rows, empty, action }: { rows: ReactNode[][]; empty: string; action?: ReactNode }) {
  return (
    <div className="rounded-md border border-line bg-surface">
      {action && <div className="flex justify-end border-b border-line px-3 py-1.5">{action}</div>}
      {rows.length === 0 ? (
        <EmptyState title={empty} />
      ) : (
        <ul className="divide-y divide-line">
          {rows.map((cells, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: read-only rows rebuilt from server data on each render.
            <li key={i} className="grid grid-cols-1 gap-1 px-3 py-2 text-sm sm:grid-cols-[2fr_1fr_1.5fr_1.5fr] sm:items-center sm:gap-3">
              {cells}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Notes({ c, userName }: { c: Customer; userName: (id: string) => string }) {
  const { workspace } = useMe();
  const [body, setBody] = useState('');
  const add = useApiMutation((b: string) => api.post(`/customers/${c.id}/notes`, { body: b }), ['/customers']);
  const canAdd = useCan('customers.edit', 'leads.edit', 'tickets.edit');
  return (
    <div className="flex flex-col gap-3">
      {canAdd && (
        <div className="flex flex-col gap-2">
          <Textarea aria-label="New note" placeholder="Add a note" value={body} onChange={(e) => setBody(e.target.value)} />
          <Button className="self-end" variant="primary" disabled={!body.trim()} loading={add.isPending} onClick={() => add.mutate(body, { onSuccess: () => setBody('') })}>
            Add note
          </Button>
        </div>
      )}
      {c.notes.length === 0 ? (
        <EmptyState title="No notes" />
      ) : (
        <ul className="flex flex-col gap-2">
          {c.notes.map((n) => (
            <li key={n.id} className="rounded border border-line bg-surface px-3 py-2 text-sm">
              <p className="whitespace-pre-wrap">{n.body}</p>
              <p className="mt-1 text-xs text-muted">
                {userName(n.authorId)} · {fmtDateTime(n.createdAt, workspace.timezone)}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const describe = (t: TimelineItem) => {
  const ch = t.changes ?? {};
  if (t.type === 'call') return `${humanize(String(ch.direction ?? ''))} call · ${labelOf(CALL_DISPOSITION, String(ch.disposition ?? ''))}`;
  if (t.type === 'note') return `Note: ${String(ch.body ?? '').slice(0, 160)}`;
  if (t.type === 'opportunity.stage_changed') return ch.from ? `Opportunity moved ${labelOf(PIPELINE_STAGE, String(ch.from))} → ${labelOf(PIPELINE_STAGE, String(ch.to ?? ''))}` : `Opportunity opened in ${labelOf(PIPELINE_STAGE, String(ch.to ?? ''))}`;
  if (t.type.startsWith('consent.')) return `Consent ${t.type.split('.')[1]} · ${labelOf(CHANNEL, String(ch.channel ?? ''))} / ${labelOf(CONSENT_PURPOSE, String(ch.purpose ?? ''))}`;
  return humanize(t.type);
};

/** Unified activity history across leads, calls, pipeline, tickets, notes, consent and audit events. */
function Timeline({ customerId }: { customerId: string }) {
  const { workspace } = useMe();
  const q = useApiQuery<{ items: TimelineItem[] }>(`/customers/${customerId}/timeline`);
  return (
    <Async q={q}>
      {(d) =>
        d.items.length === 0 ? (
          <EmptyState title="No activity yet" />
        ) : (
          <ol className="relative ml-2 border-l border-line">
            {d.items.map((t) => (
              <li key={`${t.type}-${t.id}`} className="relative py-2 pl-5">
                <span aria-hidden className={`absolute top-3.5 -left-[4.5px] size-2 rounded-full ${t.source === 'ghl' || t.source === 'integration' ? 'bg-warning' : 'bg-primary'}`} />
                <p className="text-sm">{describe(t)}</p>
                <p className="text-xs text-muted">
                  {t.actor} · <time dateTime={t.at} title={fmtDateTime(t.at, workspace.timezone)}>{fmtRelative(t.at)}</time>
                  {(t.source === 'ghl' || t.source === 'integration') && ' · via GoHighLevel'}
                </p>
              </li>
            ))}
          </ol>
        )
      }
    </Async>
  );
}
