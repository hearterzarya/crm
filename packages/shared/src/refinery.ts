import { z } from 'zod';

/**
 * Smart Lead Refinery vocabulary, shared by the API and the web app.
 * Refinement is deterministic and local: no record leaves the system for enrichment or AI processing.
 */

export const REFINERY_FIELDS = {
  recordId: 'Record ID',
  firstName: 'First name',
  lastName: 'Last name',
  fullName: 'Full name',
  companyName: 'Company name',
  recordType: 'Record type',
  businessCategory: 'Business category',
  consumerCategory: 'Consumer category',
  phone: 'Phone',
  email: 'Email',
  country: 'Country',
  state: 'State',
  city: 'City',
  zip: 'ZIP code',
  address: 'Street address',
  website: 'Website',
  serviceRequirement: 'Service requirement',
  inquiryStatus: 'Inquiry status',
  leadSource: 'Lead source',
  sourceDate: 'Source / inquiry date',
  contactPermission: 'Contact permission',
  consentTimestamp: 'Consent timestamp',
  consentSource: 'Consent source',
  doNotContact: 'Do Not Contact status',
} as const;
export type RefineryField = keyof typeof REFINERY_FIELDS;
export const REFINERY_FIELD_KEYS = Object.keys(REFINERY_FIELDS) as [RefineryField, ...RefineryField[]];

export const REFINERY_SERVICES = {
  computer_troubleshooting: 'Computer troubleshooting',
  laptop_assistance: 'Laptop assistance',
  printer_troubleshooting: 'Printer troubleshooting',
  windows_support: 'Windows support',
  email_assistance: 'Email assistance',
  wifi_troubleshooting: 'Wi-Fi troubleshooting',
  software_installation: 'Software installation',
  new_computer_setup: 'New computer setup',
  computer_training: 'Computer training',
  household_technology: 'Household technology assistance',
} as const;
export type RefineryService = keyof typeof REFINERY_SERVICES;
export const REFINERY_SERVICE_KEYS = Object.keys(REFINERY_SERVICES) as [RefineryService, ...RefineryService[]];

export const RECORD_CLASSES = { consumer: 'Individual consumer', business: 'Business', organization: 'Organization', unknown: 'Unknown record type' } as const;
export type RecordClass = keyof typeof RECORD_CLASSES;

/**
 * Final outcome of a record. Mutually exclusive: each record gets the FIRST reason that applies, in this order,
 * so the counts always add up to the number of processed records.
 */
export const REFINERY_OUTCOMES = {
  invalid_contact: 'No valid phone or email',
  business: 'Business record',
  organization: 'Organization record',
  unknown_type: 'Record type needs review',
  duplicate: 'Duplicate of an earlier record',
  suppressed: 'Do Not Contact or suppressed',
  out_of_area: 'Outside the target area',
  no_service_evidence: 'No evidence of a requested service we offer',
  filtered_out: 'Outside date range or lead source filter',
  needs_authorization: 'Contact authorization not documented',
  authorization_rejected: 'Authorization rejected in review',
  below_threshold: 'Score below the qualification threshold',
  qualified: 'Qualified',
} as const;
export type RefineryOutcome = keyof typeof REFINERY_OUTCOMES;
export const REFINERY_OUTCOME_KEYS = Object.keys(REFINERY_OUTCOMES) as [RefineryOutcome, ...RefineryOutcome[]];

/** Version 1 of the scoring model. Weights are fixed per version so a score can always be reproduced. */
export const REFINERY_SCORING = {
  version: 1,
  weights: { explicitInquiry: 35, serviceMatch: 25, recentInquiry: 15, callbackRequested: 15, verifiedContact: 10 },
  labels: {
    explicitInquiry: 'Explicit technical support inquiry',
    serviceMatch: 'Requested service matches what we offer',
    recentInquiry: 'Recent customer-initiated inquiry',
    callbackRequested: 'Customer requested a callback',
    verifiedContact: 'Contact method provided by the customer with permission',
  },
  bands: { highIntent: 80, qualified: 60 },
} as const;
export type ScoreFactor = keyof typeof REFINERY_SCORING.weights;

export const scoreBand = (score: number) => (score >= REFINERY_SCORING.bands.highIntent ? 'high_intent' : score >= REFINERY_SCORING.bands.qualified ? 'qualified' : 'review');
export const SCORE_BANDS = { high_intent: 'High intent', qualified: 'Qualified', review: 'Further review' } as const;

const stateCode = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Use two-letter state codes');
const day = z.iso.date().nullable().default(null);

export const refineryRules = z.object({
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).default('US'),
  states: z.array(stateCode).max(60).default(['FL']),
  cities: z.array(z.string().trim().min(1).max(80)).max(200).default([]),
  serviceCategories: z.array(z.enum(REFINERY_SERVICE_KEYS)).min(1).default([...REFINERY_SERVICE_KEYS]),
  inquiryFrom: day,
  inquiryTo: day,
  leadSources: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
  recentDays: z.number().int().min(1).max(730).default(90),
  minScore: z.number().int().min(0).max(100).default(REFINERY_SCORING.bands.qualified),
  limit: z.number().int().min(1).max(10_000).default(2000),
  batchSize: z.number().int().min(200).max(10_000).default(2000),
});
export type RefineryRules = z.infer<typeof refineryRules>;

export const refineryMapping = z.record(z.string().min(1).max(200), z.partialRecord(z.enum(REFINERY_FIELD_KEYS), z.string().min(1).max(200)));
export type RefineryMapping = z.infer<typeof refineryMapping>;

/** One click: sheets, mapping and rules default to every sheet, the automatic mapping and the saved rules. */
export const refineryJobInput = z.object({
  uploadId: z.uuid(),
  sheets: z.array(z.string().min(1).max(200)).min(1).max(50).optional(),
  mapping: refineryMapping.optional(),
  rules: refineryRules.optional(),
});

/**
 * The administrator's own statement about where the data came from. Cleaning and qualification run without it;
 * the qualified-lead export and GoHighLevel push are locked until it is given. Never filled in automatically.
 */
export const refineryDeclaration = z.object({
  provenance: z.string().trim().min(20, 'Describe where this database came from and on what basis people agreed to be contacted').max(2000),
  attested: z.literal(true, 'Confirm that this business is authorized to use this data'),
});

/** The five result files. Each is generated automatically when a run finishes. */
export const REFINERY_EXPORTS = {
  refined: { file: 'Refined_Database', label: 'Refined database', detail: 'Every cleaned record, for authorized internal use. Exact duplicates and empty records removed; other duplicates flagged.', pii: true },
  qualified: { file: 'Qualified_Leads', label: 'Qualified leads', detail: 'Up to the requested number of verified, eligible leads with score factors and permitted channels.', pii: true },
  summary: { file: 'Processing_Report', label: 'Processing report', detail: 'Analysis, mapping, cleaning and qualification statistics, missing evidence, scoring model and timings.', pii: false },
  review: { file: 'Review_Summary', label: 'Review summary', detail: 'Unresolved record-type and authorization counts by reason.', pii: false },
  quality: { file: 'Data_Quality_Report', label: 'Data quality report', detail: 'Column profile, missing fields, duplicates and validation errors.', pii: false },
} as const;
export type RefineryExportKind = keyof typeof REFINERY_EXPORTS;
export const REFINERY_EXPORT_KINDS = Object.keys(REFINERY_EXPORTS) as [RefineryExportKind, ...RefineryExportKind[]];
