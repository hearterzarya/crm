import { APPOINTMENT_STATUS, zonedParts, zonedWallTimeToUtc } from '@everthere/shared';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { BookAppointmentDialog } from '../components/dialogs';
import { AgentSelect, Gate, labelOf, options } from '../components/domain';
import { FormDialog } from '../components/FormDialog';
import { Async, Button, Dialog, IconButton, PageHeader, Panel, StatusBadge, useToast, type Tone } from '../components/ui';
import { api, qs, useApiMutation, useApiQuery } from '../lib/api';
import { fmtDate, fmtTime, toLocalInput } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Appt = { id: string; customerId: string; customerName: string; leadId: string | null; agent: { id: string; name: string } | null; agentId: string; title: string; startsAt: string; endsAt: string; timezone: string; status: string; notes: string; version: number };

const TONE: Record<string, Tone> = { scheduled: 'primary', confirmed: 'success', completed: 'neutral', cancelled: 'neutral', no_show: 'error' };
const pad = (n: number) => String(n).padStart(2, '0');

/** The Monday-start week containing `day` (YYYY-MM-DD), as 7 calendar days. */
function weekOf(day: string) {
  const d = new Date(`${day}T00:00:00Z`);
  const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 864e5);
  return Array.from({ length: 7 }, (_, i) => new Date(monday.getTime() + i * 864e5).toISOString().slice(0, 10));
}
const shift = (day: string, days: number) => new Date(new Date(`${day}T00:00:00Z`).getTime() + days * 864e5).toISOString().slice(0, 10);

export function AppointmentsPage() {
  const { workspace } = useMe();
  const tz = workspace.timezone;
  const p = zonedParts(new Date(), tz);
  const today = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  const [anchor, setAnchor] = useState(today);
  const [agentId, setAgentId] = useState('');
  const [bookOpen, setBookOpen] = useState(false);
  const [editing, setEditing] = useState<Appt | null>(null);
  const days = weekOf(anchor);
  const from = zonedWallTimeToUtc(`${days[0]}T00:00`, tz)!.toISOString();
  const to = zonedWallTimeToUtc(`${shift(days[6]!, 1)}T00:00`, tz)!.toISOString();
  const q = useApiQuery<Appt[]>(`/appointments${qs({ from, to, agentId })}`);
  const dayOf = (iso: string) => {
    const z = zonedParts(new Date(iso), tz);
    return `${z.year}-${pad(z.month)}-${pad(z.day)}`;
  };
  return (
    <>
      <PageHeader
        title="Appointments"
        description={`Times are shown in ${tz.replace('_', ' ')}. Each appointment also keeps the customer's own time zone for reminders.`}
        actions={
          <Gate any={['appointments.edit']}>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setBookOpen(true)}>
              Book appointment
            </Button>
          </Gate>
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <IconButton label="Previous week" onClick={() => setAnchor(shift(anchor, -7))}>
          <ChevronLeft className="size-4" />
        </IconButton>
        <Button size="sm" onClick={() => setAnchor(today)}>
          This week
        </Button>
        <IconButton label="Next week" onClick={() => setAnchor(shift(anchor, 7))}>
          <ChevronRight className="size-4" />
        </IconButton>
        <span className="text-sm font-medium num">
          {fmtDate(from, tz)} – {fmtDate(zonedWallTimeToUtc(`${days[6]}T12:00`, tz)!, tz)}
        </span>
        <Gate any={['leads.view_all']}>
          <AgentSelect aria-label="Agent" value={agentId} onChange={setAgentId} placeholder="All agents" className="w-48" />
        </Gate>
      </div>
      <Async q={q}>
        {(items) => (
          <div className="grid gap-px overflow-hidden rounded-md border border-line bg-line md:grid-cols-7">
            {days.map((d) => {
              const dayItems = items.filter((a) => dayOf(a.startsAt) === d);
              return (
                <section key={d} aria-label={d} className={d === today ? 'bg-primary-soft/40' : 'bg-surface'}>
                  <h2 className="border-b border-line px-2 py-1.5 text-xs font-semibold">
                    {new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}
                  </h2>
                  <ul className="flex min-h-28 flex-col gap-1 p-1.5">
                    {dayItems.map((a) => (
                      <li key={a.id}>
                        <button type="button" onClick={() => setEditing(a)} className="w-full rounded border border-line bg-surface p-1.5 text-left hover:border-line-strong">
                          <p className="text-xs font-medium num">
                            {fmtTime(a.startsAt, tz)}–{fmtTime(a.endsAt, tz)}
                          </p>
                          <p className="truncate text-xs">{a.customerName}</p>
                          <p className="truncate text-2xs text-muted">{a.agent?.name}</p>
                          <div className="mt-1">
                            <StatusBadge tone={TONE[a.status] ?? 'neutral'}>{labelOf(APPOINTMENT_STATUS, a.status)}</StatusBadge>
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </Async>
      <BookAppointmentDialog open={bookOpen} onClose={() => setBookOpen(false)} />
      {editing && <AppointmentDialog appt={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function AppointmentDialog({ appt, onClose }: { appt: Appt; onClose: () => void }) {
  const { workspace } = useMe();
  const toast = useToast();
  const canEdit = useCan('appointments.edit');
  const setStatus = useApiMutation((status: string) => api.patch(`/appointments/${appt.id}`, { status, version: appt.version }), ['/appointments', '/dashboard', '/leads']);
  const minutes = Math.round((new Date(appt.endsAt).getTime() - new Date(appt.startsAt).getTime()) / 60_000);
  const active = appt.status === 'scheduled' || appt.status === 'confirmed';
  const description = (
    <>
      <Link to={`/customers/${appt.customerId}`} className="text-primary hover:underline">
        {appt.customerName}
      </Link>
      {' · '}customer time {fmtTime(appt.startsAt, appt.timezone)} ({appt.timezone.replace('_', ' ')})
    </>
  );
  if (!canEdit || !active)
    return (
      <Dialog open onClose={onClose} title={appt.title} description={description} footer={<Button onClick={onClose}>Close</Button>}>
        <p className="text-sm text-muted">
          {fmtDate(appt.startsAt, workspace.timezone)} {fmtTime(appt.startsAt, workspace.timezone)} with {appt.agent?.name ?? 'an agent'} · {labelOf(APPOINTMENT_STATUS, appt.status)}
        </p>
        {appt.notes && <p className="mt-2 text-sm whitespace-pre-wrap">{appt.notes}</p>}
      </Dialog>
    );
  return (
    <FormDialog
      open
      onClose={onClose}
      title={appt.title}
      description={description}
      fields={[
          { name: 'startsAt', label: 'Starts', type: 'datetime', required: true },
          { name: 'durationMinutes', label: 'Duration (minutes)', type: 'number', required: true },
          { name: 'agentId', label: 'Agent', type: 'agent', required: true },
          { name: 'notes', label: 'Notes', type: 'textarea', wide: true },
      ]}
      initial={{ startsAt: toLocalInput(appt.startsAt, workspace.timezone), durationMinutes: String(minutes), agentId: appt.agentId, notes: appt.notes }}
      submit={(b) => api.patch(`/appointments/${appt.id}`, { ...b, durationMinutes: Number(b.durationMinutes), version: appt.version })}
      submitLabel="Save changes"
      invalidates={['/appointments', '/dashboard']}
      onDone={() => toast('Appointment updated')}
    >
      <Panel title="Outcome" className="mt-3">
          <div className="flex flex-wrap gap-2">
            {options(APPOINTMENT_STATUS)
              .filter((o) => o.value !== appt.status && o.value !== 'scheduled')
              .map((o) => (
                <Button
                  key={o.value}
                  size="sm"
                  variant={o.value === 'cancelled' || o.value === 'no_show' ? 'secondary' : 'primary'}
                  loading={setStatus.isPending && setStatus.variables === o.value}
                  onClick={() =>
                    setStatus.mutate(o.value, {
                      onSuccess: () => {
                        toast(`Marked ${o.label.toLowerCase()}`);
                        onClose();
                      },
                      onError: (e) => toast(e.message, 'error'),
                    })
                  }
                >
                  Mark {o.label.toLowerCase()}
                </Button>
              ))}
          </div>
      </Panel>
    </FormDialog>
  );
}
