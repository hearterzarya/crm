import type { ScoringRules } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../db.js';

/**
 * Transparent lead scoring. Inputs are limited to what the customer asked for and what we verified;
 * age, retirement status, technical inexperience or perceived vulnerability are never inputs.
 */

export const DEFAULT_RULES: ScoringRules = {
  rules: { voluntaryRequest: 30, serviceMatch: 20, callbackRequested: 15, contactValidated: 10, appointmentBooked: 15, specificServiceInterest: 10 },
  bands: { high: 75, medium: 50, low: 25 },
};

export type ScoreFacts = {
  customerInitiated: boolean;
  serviceOffered: boolean;
  callbackRequested: boolean;
  contactValidated: boolean;
  appointmentBooked: boolean;
  specificInterest: boolean;
};

const FACTORS: { key: keyof ScoringRules['rules']; fact: keyof ScoreFacts; label: string }[] = [
  { key: 'voluntaryRequest', fact: 'customerInitiated', label: 'Customer requested support' },
  { key: 'serviceMatch', fact: 'serviceOffered', label: 'Requested service is one we offer' },
  { key: 'callbackRequested', fact: 'callbackRequested', label: 'Customer asked for a callback' },
  { key: 'contactValidated', fact: 'contactValidated', label: 'Contact details validated' },
  { key: 'appointmentBooked', fact: 'appointmentBooked', label: 'Appointment booked' },
  { key: 'specificServiceInterest', fact: 'specificInterest', label: 'Interested in a specific service' },
];

export type ScoreResult = { score: number; band: string; breakdown: { factor: string; label: string; points: number; met: boolean }[] };

export function bandFor(score: number, bands: ScoringRules['bands']) {
  if (score >= bands.high) return 'high';
  if (score >= bands.medium) return 'medium';
  if (score >= bands.low) return 'needs_qualification';
  return 'insufficient';
}

export function computeScore(facts: ScoreFacts, rules: ScoringRules): ScoreResult {
  const breakdown = FACTORS.map(({ key, fact, label }) => ({ factor: key, label, points: facts[fact] ? rules.rules[key] : 0, met: facts[fact] }));
  const score = Math.min(100, breakdown.reduce((sum, f) => sum + f.points, 0));
  return { score, band: bandFor(score, rules.bands), breakdown };
}

export async function activeRuleSet(db: Tx, workspaceId: string) {
  const row = await db.scoringRuleSet.findFirst({ where: { workspaceId, isActive: true } });
  return row ? { version: row.version, rules: row.rules as ScoringRules } : { version: 0, rules: DEFAULT_RULES };
}

const CUSTOMER_INITIATED = new Set(['customer_inquiry', 'callback_request']);

/** Recomputes and stores a lead's score with its rule version. A history row is written only when something changed. */
export async function rescoreLead(db: Tx, workspaceId: string, leadId: string, reason: string) {
  const lead = await db.lead.findFirstOrThrow({
    where: { id: leadId, workspaceId },
    include: { customer: { include: { contactMethods: true, appointments: { where: { status: { notIn: ['cancelled'] } }, select: { id: true } } } } },
  });
  const [{ version, rules }, settings] = await Promise.all([
    activeRuleSet(db, workspaceId),
    db.systemSetting.findUnique({ where: { workspaceId_key: { workspaceId, key: 'business' } } }),
  ]);
  const offered = ((settings?.value as { offeredServices?: string[] } | undefined)?.offeredServices ?? null);
  const result = computeScore(
    {
      customerInitiated: CUSTOMER_INITIATED.has(lead.origin),
      serviceOffered: offered ? offered.includes(lead.requestedService) : true,
      callbackRequested: lead.callbackRequested,
      contactValidated: lead.customer.contactMethods.some((m) => m.verifiedAt),
      appointmentBooked: lead.customer.appointments.length > 0,
      specificInterest: !!lead.serviceInterest,
    },
    rules,
  );
  if (lead.score === result.score && lead.scoreBand === result.band) {
    const last = await db.leadScore.findFirst({ where: { leadId }, orderBy: { calculatedAt: 'desc' }, select: { ruleVersion: true } });
    if (last?.ruleVersion === version) return result;
  }
  await db.leadScore.create({
    data: { workspaceId, leadId, ruleVersion: version, score: result.score, band: result.band, breakdown: result.breakdown as Prisma.InputJsonArray, reason },
  });
  await db.lead.update({ where: { id: leadId }, data: { score: result.score, scoreBand: result.band } });
  return result;
}
