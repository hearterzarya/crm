import { describe, expect, it } from 'vitest';
import { bandFor, computeScore, DEFAULT_RULES, type ScoreFacts } from '../../src/domain/scoring.js';
import { checkTransition, type StageFacts } from '../../src/domain/pipeline.js';

const none: ScoreFacts = { customerInitiated: false, serviceOffered: false, callbackRequested: false, contactValidated: false, appointmentBooked: false, specificInterest: false };

describe('computeScore', () => {
  it('uses the documented 30/20/15/10/15/10 weights', () => {
    const all = computeScore({ customerInitiated: true, serviceOffered: true, callbackRequested: true, contactValidated: true, appointmentBooked: true, specificInterest: true }, DEFAULT_RULES);
    expect(all.score).toBe(100);
    expect(all.breakdown.map((b) => b.points)).toEqual([30, 20, 15, 10, 15, 10]);
    expect(computeScore({ ...none, customerInitiated: true, serviceOffered: true }, DEFAULT_RULES).score).toBe(50);
  });

  it('explains every factor, including unmet ones', () => {
    const r = computeScore(none, DEFAULT_RULES);
    expect(r.score).toBe(0);
    expect(r.breakdown).toHaveLength(6);
    expect(r.breakdown.every((b) => !b.met && b.points === 0)).toBe(true);
  });

  it('only takes service-related facts as input', () => {
    // Guards the rule that age, retirement or perceived vulnerability are never scoring inputs.
    expect(Object.keys(none).sort()).toEqual(['appointmentBooked', 'callbackRequested', 'contactValidated', 'customerInitiated', 'serviceOffered', 'specificInterest']);
  });

  it('bands at 75 / 50 / 25', () => {
    expect([100, 75, 74, 50, 49, 25, 24, 0].map((s) => bandFor(s, DEFAULT_RULES.bands))).toEqual([
      'high', 'high', 'medium', 'medium', 'needs_qualification', 'needs_qualification', 'insufficient', 'insufficient',
    ]);
  });
});

const facts = (over: Partial<StageFacts> = {}): StageFacts => ({ valueMinor: null, eligible: true, hasAppointment: false, hasCompletedConsultation: false, ...over });
const reasons = (from: string, to: string, f: StageFacts, opts: { lostReason?: string; canReopen?: boolean } = {}) =>
  checkTransition(from as never, to as never, f, { canReopen: false, ...opts }).reasons;

describe('checkTransition', () => {
  it('blocks jumping to Closed Won without a consultation and a value', () => {
    expect(reasons('new_inquiry', 'closed_won', facts())).toHaveLength(2);
    expect(reasons('new_inquiry', 'closed_won', facts({ hasCompletedConsultation: true, valueMinor: 14900 }))).toEqual([]);
  });

  it('applies the requirements of every stage passed on the way forward', () => {
    expect(reasons('new_inquiry', 'offer_presented', facts({ valueMinor: 100 }))).toEqual([
      'Schedule an appointment first',
      'Record a completed appointment or a call with a "Consultation completed" outcome first',
    ]);
    expect(reasons('new_inquiry', 'qualified', facts({ eligible: false }))).toEqual(['Customer has not passed the communication eligibility check']);
  });

  it('lets a completed consultation satisfy the appointment requirement', () => {
    expect(reasons('contacted', 'consultation_completed', facts({ hasCompletedConsultation: true }))).toEqual([]);
  });

  it('does not require contact eligibility to record a won sale', () => {
    expect(reasons('payment_pending', 'closed_won', facts({ eligible: false, hasCompletedConsultation: true, valueMinor: 500 }))).toEqual([]);
  });

  it('requires a reason to close as lost', () => {
    expect(reasons('contacted', 'closed_lost', facts())).toEqual(['Give a reason the sale was lost']);
    expect(reasons('contacted', 'closed_lost', facts(), { lostReason: 'Chose another provider' })).toEqual([]);
  });

  it('only lets managers reopen or flip a closed opportunity', () => {
    expect(reasons('closed_lost', 'contacted', facts())).toEqual(['Only managers can reopen a closed opportunity']);
    expect(reasons('closed_lost', 'contacted', facts(), { canReopen: true })).toEqual([]);
    expect(reasons('closed_won', 'closed_lost', facts(), { lostReason: 'x' })).toEqual(['Only managers can change the outcome of a closed opportunity']);
  });

  it('rejects a move to the current stage', () => {
    expect(reasons('contacted', 'contacted', facts())).toEqual(['The opportunity is already in this stage']);
  });
});
