import { describe, expect, it } from 'vitest';
import { evaluateEligibility, type EligibilityFacts } from '../../src/domain/eligibility.js';
import { DEFAULT_SETTINGS } from '../../src/domain/settings.js';

const granted = { channel: 'phone', purpose: 'callback', status: 'granted', capturedAt: new Date('2026-11-01T12:00:00Z') };
const base = (over: Partial<EligibilityFacts> = {}): EligibilityFacts => ({
  channel: 'phone',
  purpose: 'callback',
  customer: { doNotContact: false, anonymized: false, timezone: 'America/New_York', state: 'NY' },
  contactValue: '+12025550101',
  consents: [granted],
  activeSuppressions: [],
  service: 'slow_computer',
  settings: { ...DEFAULT_SETTINGS, serviceStates: [] },
  ...over,
});
const failed = (f: EligibilityFacts) => evaluateEligibility(f).checks.filter((c) => !c.ok).map((c) => c.code);

describe('evaluateEligibility', () => {
  it('passes a consented, unsuppressed customer', () => {
    expect(evaluateEligibility(base()).eligible).toBe(true);
  });

  it('blocks Do Not Contact, suppression and anonymized records', () => {
    expect(failed(base({ customer: { ...base().customer, doNotContact: true } }))).toEqual(['do_not_contact']);
    expect(failed(base({ activeSuppressions: [{ scope: 'phone', value: '+12025550101', customerId: null }] }))).toEqual(['suppression']);
    expect(failed(base({ activeSuppressions: [{ scope: 'customer', value: null, customerId: 'c1' }] }))).toEqual(['suppression']);
    expect(failed(base({ customer: { ...base().customer, anonymized: true } }))).toContain('record_active');
  });

  it('ignores a suppression on a different number', () => {
    expect(evaluateEligibility(base({ activeSuppressions: [{ scope: 'phone', value: '+12025550199', customerId: null }] })).eligible).toBe(true);
  });

  it('requires consent and honours the latest record per purpose', () => {
    expect(failed(base({ consents: [] }))).toEqual(['consent']);
    const revoked = { ...granted, status: 'revoked', capturedAt: new Date('2026-11-02T12:00:00Z') };
    expect(failed(base({ consents: [granted, revoked] }))).toEqual(['consent']);
    const regranted = { ...granted, capturedAt: new Date('2026-11-03T12:00:00Z') };
    expect(evaluateEligibility(base({ consents: [granted, revoked, regranted] })).eligible).toBe(true);
  });

  it('does not let consent on another channel or for marketing authorize a call', () => {
    expect(failed(base({ consents: [{ ...granted, channel: 'email' }] }))).toEqual(['consent']);
    expect(failed(base({ consents: [{ ...granted, purpose: 'marketing' }] }))).toEqual(['consent']);
  });

  it('checks service scope and service area', () => {
    expect(failed(base({ service: 'not_a_service' }))).toEqual(['service_scope']);
    const settings = { ...DEFAULT_SETTINGS, serviceStates: ['CA'] };
    expect(failed(base({ settings }))).toEqual(['service_area']);
  });

  it("checks calling hours in the customer's own time zone", () => {
    // 13:30 UTC on a Wednesday is 08:30 in New York: before the 09:00 default start.
    expect(failed(base({ at: new Date('2026-12-02T13:30:00Z') }))).toEqual(['contact_hours']);
    expect(evaluateEligibility(base({ at: new Date('2026-12-02T15:00:00Z') })).eligible).toBe(true);
    // Sunday is not a calling day by default.
    expect(failed(base({ at: new Date('2026-12-06T16:00:00Z') }))).toEqual(['contact_hours']);
    // Same instant is fine in New York but too early in Los Angeles (07:00).
    const la = base({ at: new Date('2026-12-02T15:00:00Z'), customer: { ...base().customer, timezone: 'America/Los_Angeles', state: 'CA' } });
    expect(failed(la)).toEqual(['contact_hours']);
  });

  it('refuses when the time zone cannot be determined', () => {
    expect(failed(base({ at: new Date('2026-12-02T15:00:00Z'), customer: { ...base().customer, timezone: null, state: null } }))).toEqual(['contact_hours']);
  });
});
