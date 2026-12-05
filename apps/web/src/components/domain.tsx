import {
  CHANNEL,
  CONSENT_PURPOSE,
  CONSENT_SOURCE,
  DEVICE_CATEGORY,
  LEAD_STATUS,
  SERVICE_CATEGORY,
  formatPhone,
  type Permission,
} from '@everthere/shared';
import { CheckCircle2, XCircle } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { api, useApiMutation, useApiQuery } from '../lib/api';
import { toLocalInput, fromLocalInput } from '../lib/format';
import { useCan, useMe } from '../lib/session';
import { Badge, Button, Checkbox, Dialog, Field, FormError, Input, Select, StatusBadge, Textarea, useToast, type Tone } from './ui';

type Vocab = { values: readonly string[]; labels: Record<string, string> };
export const options = (v: Vocab) => v.values.map((value) => ({ value, label: v.labels[value]! }));
export const labelOf = (v: Vocab, key: string | null | undefined) => (key ? (v.labels[key] ?? key) : '—');

const LEAD_TONES: Record<string, Tone> = {
  new_inquiry: 'primary',
  pending_verification: 'warning',
  qualified: 'success',
  callback_requested: 'primary',
  closed_won: 'success',
  ineligible: 'error',
  do_not_contact: 'error',
  duplicate: 'neutral',
  closed_lost: 'neutral',
};
export const LeadStatusBadge = ({ status }: { status: string }) => <StatusBadge tone={LEAD_TONES[status] ?? 'neutral'}>{labelOf(LEAD_STATUS, status)}</StatusBadge>;

const BAND: Record<string, [Tone, string]> = {
  high: ['success', 'High'],
  medium: ['primary', 'Medium'],
  needs_qualification: ['warning', 'Needs qualification'],
  insufficient: ['neutral', 'Insufficient'],
};
export const ScoreBadge = ({ score, band }: { score: number | null; band: string | null }) =>
  score == null ? (
    <span className="text-muted">—</span>
  ) : (
    <span className="inline-flex items-center gap-1.5">
      <span className="w-6 text-right font-medium num">{score}</span>
      <Badge tone={BAND[band ?? '']?.[0]}>{BAND[band ?? '']?.[1] ?? band}</Badge>
    </span>
  );

export type Eligibility = { eligible: boolean; channel: string; checks: { code: string; ok: boolean; message: string }[] };

/** Each gate check with its outcome, so agents see exactly why contact is or is not allowed. */
export function EligibilityChecks({ e, title }: { e: Eligibility; title: string }) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <h3>{title}</h3>
        <StatusBadge tone={e.eligible ? 'success' : 'error'}>{e.eligible ? 'Allowed' : 'Blocked'}</StatusBadge>
      </div>
      <ul className="flex flex-col gap-1 text-sm">
        {e.checks.map((c) => (
          <li key={c.code} className="flex items-start gap-2">
            {c.ok ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success" aria-label="Passed" /> : <XCircle className="mt-0.5 size-3.5 shrink-0 text-error" aria-label="Failed" />}
            <span className={c.ok ? 'text-muted' : ''}>{c.message}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ScoreBreakdown({ breakdown }: { breakdown: { factor: string; label: string; points: number; met: boolean }[] }) {
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {breakdown.map((b) => (
        <li key={b.factor} className="flex items-center justify-between gap-2">
          <span className={b.met ? '' : 'text-muted line-through decoration-line-strong'}>{b.label}</span>
          <span className={`num ${b.met ? 'font-medium' : 'text-muted'}`}>+{b.points}</span>
        </li>
      ))}
    </ul>
  );
}

export type Agent = { id: string; name: string; roles: string[] };
export function useAgents(enabled = true) {
  const can = useCan('appointments.view', 'leads.assign', 'tasks.edit', 'tickets.edit');
  return useApiQuery<Agent[]>(enabled && can ? '/agents' : null).data ?? [];
}

export function AgentSelect({ value, onChange, placeholder = 'Unassigned', role, ...rest }: { value: string; onChange: (v: string) => void; placeholder?: string; role?: string; 'aria-label'?: string; id?: string; className?: string }) {
  const agents = useAgents();
  return <Select {...rest} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} options={agents.filter((a) => !role || a.roles.includes(role)).map((a) => ({ value: a.id, label: a.name }))} />;
}

/** Shows a control only to users holding a permission; the server checks again. */
export const Gate = ({ any, children }: { any: Permission[]; children: React.ReactNode }) => (useCan(...any) ? children : null);

// ─── New inquiry (manual entry by staff, e.g. during an inbound call) ───
export function NewInquiryDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { workspace } = useMe();
  const toast = useToast();
  const navigate = useNavigate();
  const canConsent = useCan('consent.record');
  const empty = { firstName: '', lastName: '', phone: '', email: '', state: '', requestedService: 'computer_troubleshooting', deviceCategory: '', problemDescription: '', callbackRequested: true, preferredCallbackAt: '', origin: 'customer_inquiry' };
  const [f, setF] = useState(empty);
  const [consent, setConsent] = useState({ given: false, channel: 'phone', purpose: 'callback', source: 'inbound_call', evidence: '' });
  const set = <K extends keyof typeof empty>(k: K, v: (typeof empty)[K]) => setF((x) => ({ ...x, [k]: v }));
  const create = useApiMutation(
    () =>
      api.post<{ leadId: string; customerId: string; duplicate: string; eligibility: Eligibility }>('/leads', {
        ...f,
        phone: f.phone || undefined,
        email: f.email || undefined,
        state: f.state || undefined,
        deviceCategory: f.deviceCategory || undefined,
        preferredCallbackAt: f.preferredCallbackAt ? fromLocalInput(f.preferredCallbackAt, workspace.timezone)?.toISOString() : undefined,
        consents: consent.given ? [{ channel: consent.channel, purpose: consent.purpose, status: 'granted', source: consent.source, evidence: consent.evidence, capturedAt: new Date().toISOString() }] : [],
      }),
    ['/leads', '/customers', '/dashboard', '/tasks'],
  );
  const err = (p: string) => create.error?.fieldError(p);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate(undefined, {
      onSuccess: (r) => {
        toast(r.duplicate === 'single' ? 'Added to the existing customer record' : r.duplicate === 'conflict' ? 'Created; possible duplicate sent for review' : 'Inquiry recorded');
        setF(empty);
        onClose();
        navigate(`/customers/${r.customerId}`);
      },
    });
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      wide
      title="New inquiry"
      description="Record a customer's own request for help. Only record consent the customer actually gave."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="new-inquiry" loading={create.isPending}>
            Save inquiry
          </Button>
        </>
      }
    >
      <form id="new-inquiry" onSubmit={submit} className="grid gap-3 sm:grid-cols-2" noValidate>
        <Field label="First name" required error={err('firstName')}>
          <Input value={f.firstName} onChange={(e) => set('firstName', e.target.value)} autoComplete="off" />
        </Field>
        <Field label="Last name" error={err('lastName')}>
          <Input value={f.lastName} onChange={(e) => set('lastName', e.target.value)} autoComplete="off" />
        </Field>
        <Field label="Phone" hint="Phone or email is required" error={err('phone')}>
          <Input type="tel" value={f.phone} onChange={(e) => set('phone', e.target.value)} autoComplete="off" />
        </Field>
        <Field label="Email" error={err('email')}>
          <Input type="email" value={f.email} onChange={(e) => set('email', e.target.value)} autoComplete="off" />
        </Field>
        <Field label="State" hint="2-letter code; sets the customer's time zone" error={err('state')}>
          <Input value={f.state} maxLength={2} onChange={(e) => set('state', e.target.value.toUpperCase())} />
        </Field>
        <Field label="How did this request arrive?" error={err('origin')}>
          <Select value={f.origin} onChange={(e) => set('origin', e.target.value)} options={[{ value: 'customer_inquiry', label: 'Customer inquiry' }, { value: 'callback_request', label: 'Callback request' }, { value: 'manual_entry', label: 'Other (manual entry)' }]} />
        </Field>
        <Field label="Requested service" required error={err('requestedService')}>
          <Select value={f.requestedService} onChange={(e) => set('requestedService', e.target.value)} options={options(SERVICE_CATEGORY)} />
        </Field>
        <Field label="Device" error={err('deviceCategory')}>
          <Select value={f.deviceCategory} onChange={(e) => set('deviceCategory', e.target.value)} placeholder="Not specified" options={options(DEVICE_CATEGORY)} />
        </Field>
        <Field label="Problem description" className="sm:col-span-2" error={err('problemDescription')}>
          <Textarea value={f.problemDescription} onChange={(e) => set('problemDescription', e.target.value)} />
        </Field>
        <div className="flex items-end sm:col-span-1">
          <Checkbox label="Customer asked for a callback" checked={f.callbackRequested} onChange={(v) => set('callbackRequested', v)} />
        </div>
        {f.callbackRequested && (
          <Field label={`Preferred callback time (${workspace.timezone})`} error={err('preferredCallbackAt')}>
            <Input type="datetime-local" value={f.preferredCallbackAt} min={toLocalInput(new Date(), workspace.timezone)} onChange={(e) => set('preferredCallbackAt', e.target.value)} />
          </Field>
        )}
        {canConsent && (
          <fieldset className="flex flex-col gap-3 rounded border border-line p-3 sm:col-span-2">
            <legend className="px-1 text-xs font-medium">Contact authorization</legend>
            <Checkbox label="The customer authorized us to contact them" checked={consent.given} onChange={(v) => setConsent((c) => ({ ...c, given: v }))} />
            {consent.given && (
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Channel">
                  <Select value={consent.channel} onChange={(e) => setConsent((c) => ({ ...c, channel: e.target.value }))} options={options(CHANNEL)} />
                </Field>
                <Field label="Purpose">
                  <Select value={consent.purpose} onChange={(e) => setConsent((c) => ({ ...c, purpose: e.target.value }))} options={options(CONSENT_PURPOSE)} />
                </Field>
                <Field label="Captured via">
                  <Select value={consent.source} onChange={(e) => setConsent((c) => ({ ...c, source: e.target.value }))} options={options(CONSENT_SOURCE).filter((o) => ['inbound_call', 'written', 'manual'].includes(o.value))} />
                </Field>
                <Field label="Evidence" required className="sm:col-span-3" hint="What the customer said or signed, and when" error={err('consents.0.evidence')}>
                  <Textarea rows={2} value={consent.evidence} onChange={(e) => setConsent((c) => ({ ...c, evidence: e.target.value }))} />
                </Field>
              </div>
            )}
          </fieldset>
        )}
        <div className="sm:col-span-2">
          <FormError error={create.error} />
        </div>
      </form>
    </Dialog>
  );
}

/** Search-as-you-type customer chooser; stores the customer id. */
export function CustomerPicker({ value, onChange, id, ...aria }: { value: string; onChange: (id: string) => void; id?: string; 'aria-invalid'?: boolean; 'aria-describedby'?: string }) {
  const [q, setQ] = useState('');
  const [label, setLabel] = useState('');
  const results = useApiQuery<{ items: { id: string; name: string; phone: string | null; email: string | null }[] }>(q.trim().length >= 2 ? `/customers?q=${encodeURIComponent(q.trim())}&pageSize=8` : null);
  if (value)
    return (
      <div className="flex h-8 items-center justify-between rounded border border-line-strong bg-subtle px-2.5 text-sm">
        <span className="truncate">{label || 'Selected customer'}</span>
        <button type="button" className="text-xs text-primary hover:underline" onClick={() => onChange('')}>
          Change
        </button>
      </div>
    );
  return (
    <div className="relative">
      <Input id={id} {...aria} type="search" placeholder="Search by name, phone or email" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
      {results.data && (
        <ul className="absolute z-10 mt-1 max-h-56 w-full overflow-y-auto rounded border border-line bg-elevated shadow-lg">
          {results.data.items.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className="flex w-full justify-between gap-2 px-2.5 py-1.5 text-left text-sm hover:bg-subtle"
                onClick={() => {
                  setLabel(c.name);
                  onChange(c.id);
                }}
              >
                <span>{c.name}</span>
                <span className="text-xs text-muted">{c.phone ? formatPhone(c.phone) : c.email}</span>
              </button>
            </li>
          ))}
          {results.data.items.length === 0 && <li className="px-2.5 py-2 text-sm text-muted">No customers found</li>}
        </ul>
      )}
    </div>
  );
}
