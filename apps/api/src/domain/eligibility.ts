import { timezoneForState, withinLocalWindow, type BusinessSettings, type Channel, type ConsentPurpose } from '@everthere/shared';
import type { Tx } from '../db.js';
import { getBusinessSettings } from './settings.js';

/**
 * Communication eligibility — the single gate in front of every outbound contact action.
 * It is deliberately separate from lead scoring: no score can override a failed check here.
 */

export type EligibilityCheck = { code: string; ok: boolean; message: string };
export type Eligibility = { eligible: boolean; channel: Channel; checks: EligibilityCheck[] };

export type EligibilityFacts = {
  channel: Channel;
  purpose: ConsentPurpose;
  customer: { doNotContact: boolean; anonymized: boolean; timezone: string | null; state: string | null };
  contactValue: string | null;
  consents: { channel: string; purpose: string; status: string; capturedAt: Date }[];
  activeSuppressions: { scope: string; value: string | null; customerId: string | null }[];
  service: string | null;
  settings: Pick<BusinessSettings, 'callingHours' | 'offeredServices' | 'serviceStates'>;
  /** When set, also require the instant to fall inside permitted contact hours in the customer's zone. */
  at?: Date;
};

/** Consent purposes that authorize a communication of a given purpose. */
const ACCEPTED_PURPOSES: Record<ConsentPurpose, ConsentPurpose[]> = {
  callback: ['callback', 'support'],
  support: ['support', 'callback'],
  appointment_reminders: ['appointment_reminders', 'support'],
  marketing: ['marketing'],
};

export function evaluateEligibility(f: EligibilityFacts): Eligibility {
  const checks: EligibilityCheck[] = [];
  const add = (code: string, ok: boolean, message: string) => checks.push({ code, ok, message });

  add('record_active', !f.customer.anonymized, f.customer.anonymized ? 'Customer record was anonymized' : 'Customer record active');
  add('do_not_contact', !f.customer.doNotContact, f.customer.doNotContact ? 'Customer is marked Do Not Contact' : 'No Do Not Contact flag');

  const suppressed = f.activeSuppressions.some((s) => s.scope === 'customer' || (f.contactValue !== null && s.value === f.contactValue));
  add('suppression', !suppressed, suppressed ? 'Contact is on the suppression list' : 'Not on the suppression list');

  add('contact_method', f.contactValue !== null, f.contactValue ? `Has a ${f.channel === 'email' ? 'email address' : 'phone number'}` : `No ${f.channel === 'email' ? 'email address' : 'phone number'} on file`);

  const accepted = ACCEPTED_PURPOSES[f.purpose];
  const latest = new Map<string, { status: string; capturedAt: Date }>();
  for (const c of f.consents) {
    if (c.channel !== f.channel || !accepted.includes(c.purpose as ConsentPurpose)) continue;
    const prev = latest.get(c.purpose);
    if (!prev || prev.capturedAt < c.capturedAt) latest.set(c.purpose, c);
  }
  const consented = [...latest.values()].some((c) => c.status === 'granted');
  add('consent', consented, consented ? `Customer authorized ${f.channel} contact` : `No current authorization for ${f.channel} contact`);

  if (f.service !== null) {
    const inScope = f.settings.offeredServices.includes(f.service as never);
    add('service_scope', inScope, inScope ? 'Request is within offered services' : 'Requested service is not offered');
  }
  if (f.settings.serviceStates.length > 0) {
    const inArea = !!f.customer.state && f.settings.serviceStates.includes(f.customer.state);
    add('service_area', inArea, inArea ? 'Customer is in the service area' : 'Customer state is outside the service area or unknown');
  }

  if (f.at && f.channel !== 'email') {
    const tz = f.customer.timezone ?? timezoneForState(f.customer.state);
    if (!tz) add('contact_hours', false, 'Customer time zone is unknown, so permitted contact hours cannot be confirmed');
    else {
      const ok = withinLocalWindow(f.at, tz, f.settings.callingHours);
      add('contact_hours', ok, ok ? 'Within permitted contact hours for the customer' : `Outside permitted contact hours (${f.settings.callingHours.start}–${f.settings.callingHours.end} ${tz})`);
    }
  }

  return { eligible: checks.every((c) => c.ok), channel: f.channel, checks };
}

export async function activeSuppressionsFor(db: Tx, workspaceId: string, customerId: string, values: string[]) {
  return db.suppressionRecord.findMany({
    where: { workspaceId, liftedAt: null, OR: [{ customerId }, ...(values.length ? [{ value: { in: values } }] : [])] },
    select: { scope: true, value: true, customerId: true, reason: true, createdAt: true },
  });
}

export async function checkEligibility(
  db: Tx,
  workspaceId: string,
  customerId: string,
  opts: { channel: Channel; purpose?: ConsentPurpose; service?: string | null; at?: Date },
): Promise<Eligibility> {
  const customer = await db.customer.findFirstOrThrow({
    where: { id: customerId, workspaceId },
    include: { contactMethods: true, consents: true },
  });
  const type = opts.channel === 'email' ? 'email' : 'phone';
  const methods = customer.contactMethods.filter((m) => m.type === type).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
  const [settings, suppressions] = await Promise.all([
    getBusinessSettings(db, workspaceId),
    activeSuppressionsFor(db, workspaceId, customerId, customer.contactMethods.map((m) => m.value)),
  ]);
  return evaluateEligibility({
    channel: opts.channel,
    purpose: opts.purpose ?? 'callback',
    customer: { doNotContact: customer.doNotContact, anonymized: !!customer.anonymizedAt, timezone: customer.timezone, state: customer.state },
    contactValue: methods[0]?.value ?? null,
    consents: customer.consents,
    activeSuppressions: suppressions,
    service: opts.service ?? null,
    settings,
    at: opts.at,
  });
}
