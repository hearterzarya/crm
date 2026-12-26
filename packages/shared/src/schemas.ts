import { z } from 'zod';
import {
  APPOINTMENT_STATUS,
  BILLING_INTERVAL,
  CALL_DISPOSITION,
  CHANNEL,
  CONSENT_PURPOSE,
  CONSENT_SOURCE,
  DEVICE_CATEGORY,
  LEAD_ORIGIN,
  LEAD_STATUS,
  MEMBERSHIP_STATUS,
  PAYMENT_STATUS,
  PAYMENT_VERIFICATION,
  PIPELINE_STAGE,
  PRIORITY,
  SERVICE_CATEGORY,
  SOURCE_KIND,
  ACCESS_METHOD,
  REVIEW_STATUS,
  SUPPRESSION_REASON,
  TASK_STATUS,
  TASK_TYPE,
  TICKET_STATUS,
  WORKFLOW_ACTION,
  WORKFLOW_TRIGGER,
} from './enums.js';

const e = <T extends readonly [string, ...string[]]>(v: { values: T }) => z.enum(v.values);
const id = z.uuid();
const text = (max: number) => z.string().trim().max(max);
const isoDate = z.iso.datetime({ offset: true });
const timezone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'Unknown time zone');
const minor = z.number().int().min(0).max(100_000_000);

export const loginInput = z.object({
  email: z.email().max(254),
  password: z.string().min(1).max(200),
  totp: z.string().regex(/^\d{6}$/).optional(),
});

export const passwordPolicy = z
  .string()
  .min(12, 'Use at least 12 characters')
  .max(200)
  .refine((p) => /[a-z]/i.test(p) && /\d/.test(p), 'Use letters and at least one number');

export const consentInput = z.object({
  channel: e(CHANNEL),
  purpose: e(CONSENT_PURPOSE),
  status: z.enum(['granted', 'revoked']),
  source: e(CONSENT_SOURCE),
  evidence: text(2000).min(3, 'Describe where and how consent was captured'),
  capturedAt: isoDate,
});

export const inquiryInput = z
  .object({
    firstName: text(80).min(1),
    lastName: text(80).default(''),
    phone: text(40).optional(),
    email: text(254).optional(),
    state: z.string().length(2).toUpperCase().optional(),
    timezone: timezone.optional(),
    preferredChannel: e(CHANNEL).default('phone'),
    requestedService: e(SERVICE_CATEGORY),
    deviceCategory: e(DEVICE_CATEGORY).optional(),
    problemDescription: text(2000).default(''),
    serviceInterest: text(200).optional(),
    callbackRequested: z.boolean().default(false),
    preferredCallbackAt: isoDate.optional(),
    origin: e(LEAD_ORIGIN).default('manual_entry'),
    sourceId: id.optional(),
    campaignId: id.optional(),
    consents: z.array(consentInput).max(6).default([]),
  })
  .refine((v) => v.phone || v.email, { message: 'Provide a phone number or email', path: ['phone'] });
export type InquiryInput = z.infer<typeof inquiryInput>;

export const leadUpdateInput = z.object({
  status: e(LEAD_STATUS).optional(),
  requestedService: e(SERVICE_CATEGORY).optional(),
  deviceCategory: e(DEVICE_CATEGORY).nullable().optional(),
  problemDescription: text(2000).optional(),
  serviceInterest: text(200).nullable().optional(),
  callbackRequested: z.boolean().optional(),
  preferredCallbackAt: isoDate.nullable().optional(),
  nextActionAt: isoDate.nullable().optional(),
  lostReason: text(200).nullable().optional(),
  version: z.number().int(),
});

export const assignInput = z.object({ leadIds: z.array(id).min(1).max(200), assigneeId: id.nullable() });

export const customerUpdateInput = z.object({
  firstName: text(80).min(1).optional(),
  lastName: text(80).optional(),
  state: z.string().length(2).toUpperCase().nullable().optional(),
  timezone: timezone.optional(),
  preferredChannel: e(CHANNEL).optional(),
});

export const contactMethodInput = z.object({ type: z.enum(['phone', 'email']), value: text(254).min(3), isPrimary: z.boolean().default(false) });

export const suppressionInput = z.object({
  scope: z.enum(['customer', 'phone', 'email']),
  value: text(254).optional(),
  customerId: id.optional(),
  reason: e(SUPPRESSION_REASON),
  note: text(500).default(''),
});

export const liftSuppressionInput = z.object({ reason: text(500).min(10, 'Explain why the restriction can be lifted') });

export const noteInput = z.object({ body: text(5000).min(1), leadId: id.optional() });

export const taskInput = z.object({
  title: text(200).min(1),
  description: text(5000).default(''),
  type: e(TASK_TYPE).default('general'),
  priority: e(PRIORITY).default('normal'),
  status: e(TASK_STATUS).default('open'),
  dueAt: isoDate.nullable().optional(),
  remindAt: isoDate.nullable().optional(),
  assigneeId: id.nullable().optional(),
  customerId: id.nullable().optional(),
  leadId: id.nullable().optional(),
  opportunityId: id.nullable().optional(),
});

export const appointmentInput = z
  .object({
    customerId: id,
    leadId: id.nullable().optional(),
    agentId: id,
    title: text(200).min(1),
    startsAt: isoDate,
    durationMinutes: z.number().int().min(10).max(480),
    timezone,
    notes: text(2000).default(''),
  });

export const appointmentUpdateInput = z.object({
  startsAt: isoDate.optional(),
  durationMinutes: z.number().int().min(10).max(480).optional(),
  agentId: id.optional(),
  status: e(APPOINTMENT_STATUS).optional(),
  notes: text(2000).optional(),
  version: z.number().int(),
});

export const callLogInput = z.object({
  customerId: id,
  leadId: id.nullable().optional(),
  direction: z.enum(['outbound', 'inbound']),
  disposition: e(CALL_DISPOSITION),
  startedAt: isoDate,
  durationSec: z.number().int().min(0).max(36_000).nullable().optional(),
  notes: text(5000).default(''),
  callbackAt: isoDate.nullable().optional(),
});

export const opportunityInput = z.object({
  customerId: id,
  leadId: id.nullable().optional(),
  name: text(200).min(1),
  valueMinor: minor.nullable().optional(),
  assignedToId: id.nullable().optional(),
  stageKey: e(PIPELINE_STAGE).default('new_inquiry'),
});

export const moveOpportunityInput = z.object({
  stageKey: e(PIPELINE_STAGE),
  version: z.number().int(),
  lostReason: text(200).optional(),
  note: text(1000).optional(),
});

export const opportunityUpdateInput = z.object({
  name: text(200).min(1).optional(),
  valueMinor: minor.nullable().optional(),
  assignedToId: id.nullable().optional(),
  version: z.number().int(),
});

export const ticketInput = z.object({
  customerId: id,
  category: e(SERVICE_CATEGORY),
  issueSummary: text(200).min(1),
  description: text(10_000).default(''),
  priority: e(PRIORITY).default('normal'),
  assignedToId: id.nullable().optional(),
});

export const ticketUpdateInput = z.object({
  status: e(TICKET_STATUS).optional(),
  priority: e(PRIORITY).optional(),
  assignedToId: id.nullable().optional(),
  resolution: text(5000).optional(),
  remoteSessionAuthorized: z.boolean().optional(),
  authorizationNote: text(1000).optional(),
  satisfactionScore: z.number().int().min(1).max(5).nullable().optional(),
  feedback: text(2000).optional(),
  version: z.number().int(),
});

export const paymentInput = z.object({
  customerId: id,
  opportunityId: id.nullable().optional(),
  servicePlanId: id.nullable().optional(),
  serviceName: text(200).min(1),
  amountMinor: minor.min(1),
  currency: z.string().length(3).toUpperCase().default('USD'),
  status: e(PAYMENT_STATUS),
  paidAt: isoDate.nullable().optional(),
  processor: text(60).min(1),
  externalTransactionId: text(200).min(1),
  verificationSource: e(PAYMENT_VERIFICATION),
  verificationNote: text(1000).min(5, 'Record what evidence was checked'),
});

export const refundInput = z.object({
  amountMinor: minor.min(1),
  kind: z.enum(['refund', 'chargeback']),
  reason: text(500).min(1),
  externalRef: text(200).optional(),
  occurredAt: isoDate,
});

export const servicePlanInput = z.object({
  name: text(120).min(1),
  kind: z.enum(['one_time_service', 'membership']),
  billingInterval: e(BILLING_INTERVAL),
  priceMinor: minor.min(1),
  currency: z.string().length(3).toUpperCase().default('USD'),
  active: z.boolean().default(true),
});

export const membershipInput = z.object({
  customerId: id,
  planId: id,
  externalSubscriptionId: text(200).optional(),
  status: e(MEMBERSHIP_STATUS),
  startsAt: isoDate,
  renewsAt: isoDate.nullable().optional(),
  expiresAt: isoDate.nullable().optional(),
});

export const membershipUpdateInput = z.object({
  status: e(MEMBERSHIP_STATUS).optional(),
  renewsAt: isoDate.nullable().optional(),
  expiresAt: isoDate.nullable().optional(),
  cancelAtPeriodEnd: z.boolean().optional(),
});

export const sourceInput = z.object({
  name: text(120).min(1),
  kind: e(SOURCE_KIND),
  officialUrl: z.url().max(500).nullable().optional(),
  accessMethod: e(ACCESS_METHOD),
  authorizationStatus: e(REVIEW_STATUS).default('pending'),
  termsReviewStatus: e(REVIEW_STATUS).default('pending'),
  permittedFields: z.array(text(60)).max(30).default([]),
  serviceCategories: z.array(e(SERVICE_CATEGORY)).default([]),
  notes: text(2000).default(''),
});

export const campaignInput = z.object({
  name: text(120).min(1),
  sourceId: id.nullable().optional(),
  externalId: text(120).nullable().optional(),
  channel: text(60).default(''),
  startsOn: z.iso.date().nullable().optional(),
  endsOn: z.iso.date().nullable().optional(),
  active: z.boolean().default(true),
});

export const spendInput = z.object({
  campaignId: id,
  spentOn: z.iso.date(),
  amountMinor: minor.min(1),
  currency: z.string().length(3).toUpperCase().default('USD'),
  note: text(500).default(''),
});

export const discoveryOpportunityInput = z.object({
  sourceId: id,
  externalRef: text(200).min(1),
  serviceCategory: e(SERVICE_CATEGORY),
  title: text(300).min(1),
  summary: text(2000).default(''),
  url: z.url().max(1000).nullable().optional(),
  postedAt: isoDate.nullable().optional(),
});

export const workflowCondition = z.object({
  field: z.enum(['lead.status', 'lead.origin', 'lead.requestedService', 'lead.sourceId', 'lead.assignedToId', 'lead.callbackRequested', 'eligibility.phone', 'appointment.status', 'payment.status', 'membership.status', 'context.businessHours']),
  op: z.enum(['eq', 'neq', 'in', 'is_set', 'is_not_set']),
  value: z.union([z.string(), z.boolean(), z.array(z.string())]).optional(),
});

export const workflowAction = z.object({
  type: e(WORKFLOW_ACTION),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).default({}),
});

export const workflowDefinition = z.object({
  conditions: z.array(workflowCondition).max(20).default([]),
  actions: z.array(workflowAction).min(1).max(10),
});

export const workflowInput = z.object({
  name: text(120).min(1),
  trigger: e(WORKFLOW_TRIGGER),
  definition: workflowDefinition,
});

export const scoringRulesInput = z.object({
  rules: z.object({
    voluntaryRequest: z.number().int().min(0).max(100),
    serviceMatch: z.number().int().min(0).max(100),
    callbackRequested: z.number().int().min(0).max(100),
    contactValidated: z.number().int().min(0).max(100),
    appointmentBooked: z.number().int().min(0).max(100),
    specificServiceInterest: z.number().int().min(0).max(100),
  }),
  bands: z.object({ high: z.number().int().min(1).max(100), medium: z.number().int().min(1).max(100), low: z.number().int().min(0).max(100) }),
});
export type ScoringRules = z.infer<typeof scoringRulesInput>;

export const userInput = z.object({
  email: z.email().max(254),
  name: text(120).min(1),
  roleKeys: z.array(z.string()).min(1),
  password: passwordPolicy,
});

export const userUpdateInput = z.object({
  name: text(120).min(1).optional(),
  roleKeys: z.array(z.string()).min(1).optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

export const CRM_CUSTOM_FIELD_TARGETS = [
  'customer.state',
  'customer.timezone',
  'customer.preferredChannel',
  'customer.tags',
  'customer.note',
  'lead.serviceInterest',
  'lead.problemDescription',
] as const;
export type CrmCustomFieldTarget = (typeof CRM_CUSTOM_FIELD_TARGETS)[number];

export const ghlConnectionInput = z.object({
  name: text(120).min(1).default('GoHighLevel'),
  locationId: z.string().trim().regex(/^[A-Za-z0-9]{10,40}$/, 'Location ID looks malformed'),
  token: z.string().trim().min(20).max(500).optional(),
});

export const ghlSyncSettingsInput = z.object({
  pipelineId: z.string().max(60).nullable(),
  stageMapping: z.partialRecord(e(PIPELINE_STAGE), z.string().max(60)).default({}),
  userMapping: z.record(z.uuid(), z.string().max(60)).default({}),
  customFieldMapping: z.record(z.string().max(80), z.enum(CRM_CUSTOM_FIELD_TARGETS)).default({}),
  calendarId: z.string().max(60).nullable().default(null),
  outboundContacts: z.boolean().default(false),
  outboundOpportunities: z.boolean().default(false),
  autoSyncEnabled: z.boolean().default(false),
  autoSyncIntervalHours: z.number().int().min(1).max(24).default(6),
  syncOpportunities: z.boolean().default(true),
  syncCalls: z.boolean().default(true),
  importBatchSize: z.number().int().min(10).max(100).default(100),
});

export const businessSettingsInput = z.object({
  businessName: text(120).min(1),
  timezone,
  callingHours: z.object({ start: z.string().regex(/^\d{2}:\d{2}$/), end: z.string().regex(/^\d{2}:\d{2}$/), days: z.array(z.number().int().min(0).max(6)).min(1) }),
  offeredServices: z.array(e(SERVICE_CATEGORY)).min(1),
  serviceStates: z.array(z.string().length(2)).default([]),
  automationPaused: z.boolean().default(false),
  revenueRecognition: z.enum(['cash', 'net_of_refunds']).default('net_of_refunds'),
});
export type BusinessSettings = z.infer<typeof businessSettingsInput>;

export const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  sort: z.string().max(40).optional(),
  dir: z.enum(['asc', 'desc']).default('desc'),
  q: z.string().trim().max(120).optional(),
});

export const dateRangeQuery = z.object({
  from: isoDate,
  to: isoDate,
});
