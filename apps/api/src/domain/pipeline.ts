import { PIPELINE_STAGE, type PipelineStageKey } from '@everthere/shared';

/** Facts about an opportunity that stage requirements are checked against. Loaded by the caller. */
export type StageFacts = {
  valueMinor: number | null;
  eligible: boolean;
  hasAppointment: boolean;
  hasCompletedConsultation: boolean;
};

const ORDER = PIPELINE_STAGE.values;
const CLOSED: PipelineStageKey[] = ['closed_won', 'closed_lost'];

type Requirement = { test: (f: StageFacts) => boolean; message: string };
const ELIGIBLE: Requirement = { test: (f) => f.eligible, message: 'Customer has not passed the communication eligibility check' };
const BOOKED: Requirement = { test: (f) => f.hasAppointment || f.hasCompletedConsultation, message: 'Schedule an appointment first' };
const CONSULTED: Requirement = {
  test: (f) => f.hasCompletedConsultation,
  message: 'Record a completed appointment or a call with a "Consultation completed" outcome first',
};
const VALUED: Requirement = { test: (f) => (f.valueMinor ?? 0) > 0, message: 'Set the deal value first' };

/** What a stage itself demands. Moving forward must also satisfy every open stage it passes. */
const STAGE_REQUIREMENTS: Partial<Record<PipelineStageKey, Requirement[]>> = {
  eligibility_verified: [ELIGIBLE],
  appointment_scheduled: [BOOKED],
  consultation_completed: [CONSULTED],
  offer_presented: [VALUED],
};

function requirementsFor(to: PipelineStageKey): Requirement[] {
  if (to === 'closed_lost') return [];
  // Whether a sale happened does not depend on whether we may still contact the customer.
  if (to === 'closed_won') return [CONSULTED, VALUED];
  return [...new Set(ORDER.slice(0, ORDER.indexOf(to) + 1).flatMap((s) => STAGE_REQUIREMENTS[s] ?? []))];
}

export type TransitionCheck = { allowed: boolean; reasons: string[]; needsReopenPermission: boolean };

export function checkTransition(from: PipelineStageKey, to: PipelineStageKey, facts: StageFacts, opts: { lostReason?: string; canReopen: boolean }): TransitionCheck {
  const reasons: string[] = [];
  if (from === to) reasons.push('The opportunity is already in this stage');
  const reopening = CLOSED.includes(from) && !CLOSED.includes(to);
  if (reopening && !opts.canReopen) reasons.push('Only managers can reopen a closed opportunity');
  if (CLOSED.includes(from) && CLOSED.includes(to) && from !== to && !opts.canReopen) reasons.push('Only managers can change the outcome of a closed opportunity');
  if (to === 'closed_lost' && !opts.lostReason?.trim()) reasons.push('Give a reason the sale was lost');
  for (const r of requirementsFor(to)) if (!r.test(facts)) reasons.push(r.message);
  return { allowed: reasons.length === 0, reasons, needsReopenPermission: reopening };
}

export const stageStatus = (key: PipelineStageKey) => (key === 'closed_won' ? 'won' : key === 'closed_lost' ? 'lost' : 'open') as 'open' | 'won' | 'lost';
export const stageIndex = (key: PipelineStageKey) => ORDER.indexOf(key);
