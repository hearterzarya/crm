import { CALL_DISPOSITION, formatPhone, PAYMENT_STATUS, PAYMENT_VERIFICATION, PRIORITY, SERVICE_CATEGORY, TASK_TYPE } from '@everthere/shared';
import { ExternalLink, PhoneCall } from 'lucide-react';
import { useState } from 'react';
import { api, useApiMutation } from '../lib/api';
import { useMe } from '../lib/session';
import { EligibilityChecks, options, type Eligibility } from './domain';
import { FormDialog, nowLocal } from './FormDialog';
import { Button, Dialog, FormError, useToast } from './ui';

type Ctx = { customerId?: string; leadId?: string };
type DialogProps = Ctx & { open: boolean; onClose: () => void };
const customerField = (c: Ctx) => (c.customerId ? [] : [{ name: 'customerId', label: 'Customer', type: 'customer' as const, required: true, wide: true }]);
const withContext = (c: Ctx, body: Record<string, unknown>) => ({ ...body, ...(c.customerId ? { customerId: c.customerId } : {}), ...(c.leadId ? { leadId: c.leadId } : {}) });

export function LogCallDialog({ open, onClose, ...c }: DialogProps) {
  const { workspace } = useMe();
  const toast = useToast();
  return (
    <FormDialog
      open={open}
      onClose={onClose}
      title="Log call"
      description="Record a call made or received in GoHighLevel. Outbound calls to customers who fail the eligibility check are flagged for review."
      fields={[
        ...customerField(c),
        { name: 'direction', label: 'Direction', type: 'select', required: true, options: [{ value: 'outbound', label: 'Outbound' }, { value: 'inbound', label: 'Inbound' }] },
        { name: 'disposition', label: 'Outcome', type: 'select', required: true, options: options(CALL_DISPOSITION) },
        { name: 'startedAt', label: 'Started', type: 'datetime', required: true },
        { name: 'durationSec', label: 'Duration (seconds)', type: 'number' },
        { name: 'callbackAt', label: 'Call back at', type: 'datetime', when: (v) => v.disposition === 'callback_requested' },
        { name: 'notes', label: 'Notes', type: 'textarea', wide: true },
      ]}
      initial={{ direction: 'outbound', disposition: 'answered', startedAt: nowLocal(workspace.timezone) }}
      submit={(b) => api.post('/calls', withContext(c, b))}
      invalidates={['/calls', '/customers', '/leads', '/dashboard', '/tasks']}
      onDone={() => toast('Call logged')}
    />
  );
}

/**
 * Pre-call check: runs the eligibility gate at this moment. Only when it passes does it reveal the number and
 * the GoHighLevel contact link; dialing itself happens in GoHighLevel.
 */
export function CallCheckDialog({ open, onClose, customerId, leadId }: DialogProps) {
  const [result, setResult] = useState<(Eligibility & { ghlContactUrl: string | null; phone: string | null }) | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const check = useApiMutation(() => api.post<Eligibility & { ghlContactUrl: string | null; phone: string | null }>('/calls/check', { customerId, leadId }));
  return (
    <>
      <Dialog
        open={open && !logOpen}
        onClose={() => {
          setResult(null);
          onClose();
        }}
        title="Start a call"
        description="Calls are placed in GoHighLevel. This checks consent, suppression and the customer's local calling hours first."
        footer={
          result?.eligible ? (
            <Button variant="primary" onClick={() => setLogOpen(true)}>
              Log the call outcome
            </Button>
          ) : (
            <Button variant="primary" icon={<PhoneCall className="size-4" />} loading={check.isPending} onClick={() => check.mutate(undefined, { onSuccess: setResult })}>
              Check eligibility
            </Button>
          )
        }
      >
        {result ? (
          <div className="flex flex-col gap-3 text-sm">
            <EligibilityChecks title="Phone contact right now" e={result} />
            {result.eligible && (
              <div className="flex flex-col gap-2 rounded border border-line bg-subtle p-3">
                {result.phone && <p className="text-base font-medium num">{formatPhone(result.phone)}</p>}
                {result.ghlContactUrl ? (
                  <a href={result.ghlContactUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
                    Open contact in GoHighLevel <ExternalLink className="size-3.5" aria-hidden />
                  </a>
                ) : (
                  <p className="text-muted">This customer is not linked to a GoHighLevel contact yet; place the call from GoHighLevel by searching the number.</p>
                )}
              </div>
            )}
          </div>
        ) : (
          <FormError error={check.error} />
        )}
      </Dialog>
      <LogCallDialog
        open={logOpen}
        onClose={() => {
          setLogOpen(false);
          setResult(null);
          onClose();
        }}
        customerId={customerId}
        leadId={leadId}
      />
    </>
  );
}

/** `timezone` is the customer's zone when known; it is stored with the appointment for reminders and display. */
export function BookAppointmentDialog({ open, onClose, timezone, ...c }: DialogProps & { timezone?: string | null }) {
  const { workspace } = useMe();
  const toast = useToast();
  return (
    <FormDialog
      open={open}
      onClose={onClose}
      title="Book appointment"
      description="Double-booking an agent or customer is refused."
      fields={[
        ...customerField(c),
        { name: 'title', label: 'Title', required: true, wide: true, placeholder: 'e.g. Printer setup consultation' },
        { name: 'agentId', label: 'Agent', type: 'agent', required: true, placeholder: 'Choose agent' },
        { name: 'startsAt', label: 'Starts', type: 'datetime', required: true },
        { name: 'durationMinutes', label: 'Duration', type: 'select', required: true, options: ['15', '30', '45', '60', '90', '120'].map((m) => ({ value: m, label: `${m} minutes` })) },
        { name: 'notes', label: 'Notes', type: 'textarea', wide: true },
      ]}
      initial={{ durationMinutes: '30' }}
      submit={(b) => api.post('/appointments', withContext(c, { ...b, durationMinutes: Number(b.durationMinutes), timezone: timezone ?? workspace.timezone }))}
      invalidates={['/appointments', '/customers', '/dashboard', '/leads']}
      onDone={() => toast('Appointment booked')}
    />
  );
}

export function NewTaskDialog({ open, onClose, ...c }: DialogProps) {
  const toast = useToast();
  return (
    <FormDialog
      open={open}
      onClose={onClose}
      title="New task"
      fields={[
        { name: 'title', label: 'Title', required: true, wide: true },
        { name: 'type', label: 'Type', type: 'select', required: true, options: options(TASK_TYPE) },
        { name: 'priority', label: 'Priority', type: 'select', required: true, options: options(PRIORITY) },
        { name: 'assigneeId', label: 'Assignee', type: 'agent' },
        { name: 'dueAt', label: 'Due', type: 'datetime' },
        { name: 'remindAt', label: 'Remind at', type: 'datetime' },
        { name: 'description', label: 'Details', type: 'textarea', wide: true },
      ]}
      initial={{ type: 'general', priority: 'normal' }}
      submit={(b) => api.post('/tasks', withContext(c, b))}
      invalidates={['/tasks', '/customers', '/dashboard']}
      onDone={() => toast('Task created')}
    />
  );
}

export function NewTicketDialog({ open, onClose, ...c }: DialogProps) {
  const toast = useToast();
  return (
    <FormDialog
      open={open}
      onClose={onClose}
      title="New support ticket"
      fields={[
        ...customerField(c),
        { name: 'issueSummary', label: 'Issue', required: true, wide: true },
        { name: 'category', label: 'Category', type: 'select', required: true, options: options(SERVICE_CATEGORY) },
        { name: 'priority', label: 'Priority', type: 'select', required: true, options: options(PRIORITY) },
        { name: 'assignedToId', label: 'Assign to', type: 'agent' },
        { name: 'description', label: 'Details', type: 'textarea', wide: true },
      ]}
      initial={{ category: 'computer_troubleshooting', priority: 'normal' }}
      submit={(b) => api.post('/tickets', withContext({ customerId: c.customerId }, b))}
      invalidates={['/tickets', '/customers', '/dashboard']}
      onDone={() => toast('Ticket created')}
    />
  );
}

export function NewOpportunityDialog({ open, onClose, ...c }: DialogProps) {
  const toast = useToast();
  return (
    <FormDialog
      open={open}
      onClose={onClose}
      title="New opportunity"
      description="An opportunity is a potential sale. It never counts as revenue; only verified payments do."
      fields={[
        ...customerField(c),
        { name: 'name', label: 'Name', required: true, wide: true, placeholder: 'e.g. New laptop setup' },
        { name: 'valueMinor', label: 'Expected value (USD)', type: 'money' },
        { name: 'assignedToId', label: 'Owner', type: 'agent' },
      ]}
      submit={(b) => api.post('/opportunities', withContext(c, b))}
      invalidates={['/opportunities', '/pipelines', '/customers', '/dashboard']}
      onDone={() => toast('Opportunity created')}
    />
  );
}

export function RecordPaymentDialog({ open, onClose, ...c }: DialogProps & { opportunityId?: string }) {
  const toast = useToast();
  return (
    <FormDialog
      open={open}
      onClose={onClose}
      title="Record verified payment"
      description="Only record money you have confirmed in the payment processor or GoHighLevel. Never enter card or bank details here."
      fields={[
        ...customerField(c),
        { name: 'serviceName', label: 'Service', required: true },
        { name: 'amountMinor', label: 'Amount (USD)', type: 'money', required: true },
        { name: 'status', label: 'Status', type: 'select', required: true, options: options(PAYMENT_STATUS).filter((o) => ['pending', 'authorized', 'paid', 'failed'].includes(o.value)) },
        { name: 'paidAt', label: 'Paid at', type: 'datetime', when: (v) => v.status === 'paid' },
        { name: 'processor', label: 'Processor', required: true, placeholder: 'e.g. Stripe, GoHighLevel Payments' },
        { name: 'externalTransactionId', label: 'Processor transaction ID', required: true, hint: 'Prevents the same payment being recorded twice' },
        { name: 'verificationSource', label: 'Verified via', type: 'select', required: true, options: options(PAYMENT_VERIFICATION) },
        { name: 'verificationNote', label: 'Verification evidence', type: 'textarea', required: true, wide: true, hint: 'What you checked, e.g. "Charge ch_… shows succeeded in Stripe dashboard"' },
      ]}
      initial={{ status: 'paid', verificationSource: 'manual_verified' }}
      submit={(b) => api.post('/payments', withContext({ customerId: c.customerId }, { ...b, ...(c.opportunityId ? { opportunityId: c.opportunityId } : {}) }))}
      invalidates={['/payments', '/customers', '/dashboard', '/opportunities', '/reports']}
      onDone={() => toast('Payment recorded')}
    />
  );
}
