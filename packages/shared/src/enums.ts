/** Domain vocabularies shared by the API (validation, DB enums) and the web app (labels, filters). */

const labelled = <const T extends readonly string[]>(values: T, labels: Record<T[number], string>) => ({
  values,
  labels,
});

export const LEAD_STATUS = labelled(
  [
    'new_inquiry',
    'pending_verification',
    'qualified',
    'callback_requested',
    'contacted',
    'appointment_scheduled',
    'consultation_completed',
    'offer_presented',
    'payment_pending',
    'closed_won',
    'closed_lost',
    'follow_up_requested',
    'duplicate',
    'ineligible',
    'do_not_contact',
  ],
  {
    new_inquiry: 'New inquiry',
    pending_verification: 'Pending verification',
    qualified: 'Qualified',
    callback_requested: 'Callback requested',
    contacted: 'Contacted',
    appointment_scheduled: 'Appointment scheduled',
    consultation_completed: 'Consultation completed',
    offer_presented: 'Offer presented',
    payment_pending: 'Payment pending',
    closed_won: 'Closed won',
    closed_lost: 'Closed lost',
    follow_up_requested: 'Follow-up requested',
    duplicate: 'Duplicate',
    ineligible: 'Ineligible',
    do_not_contact: 'Do not contact',
  },
);
export type LeadStatus = (typeof LEAD_STATUS.values)[number];

/** How the lead reached us. Only customer-initiated origins may enter the callback queue without further evidence. */
export const LEAD_ORIGIN = labelled(['customer_inquiry', 'callback_request', 'import', 'ghl_sync', 'manual_entry'], {
  customer_inquiry: 'Customer inquiry',
  callback_request: 'Callback request',
  import: 'Import',
  ghl_sync: 'GoHighLevel',
  manual_entry: 'Manual entry',
});
export type LeadOrigin = (typeof LEAD_ORIGIN.values)[number];

export const SERVICE_CATEGORY = labelled(
  [
    'computer_troubleshooting',
    'printer_connectivity',
    'wifi',
    'slow_computer',
    'windows_issues',
    'email_setup',
    'software_installation',
    'new_computer_setup',
    'computer_training',
    'general_home_tech',
  ],
  {
    computer_troubleshooting: 'Computer troubleshooting',
    printer_connectivity: 'Printer connectivity',
    wifi: 'Wi-Fi problems',
    slow_computer: 'Slow computer',
    windows_issues: 'Windows issues',
    email_setup: 'Email configuration',
    software_installation: 'Software installation',
    new_computer_setup: 'New computer setup',
    computer_training: 'Computer training',
    general_home_tech: 'General home technology',
  },
);
export type ServiceCategory = (typeof SERVICE_CATEGORY.values)[number];

export const DEVICE_CATEGORY = labelled(['windows_pc', 'mac', 'laptop', 'printer', 'router', 'tablet', 'phone', 'other'], {
  windows_pc: 'Windows PC',
  mac: 'Mac',
  laptop: 'Laptop',
  printer: 'Printer',
  router: 'Router / Wi-Fi',
  tablet: 'Tablet',
  phone: 'Phone',
  other: 'Other',
});

export const CHANNEL = labelled(['phone', 'sms', 'email'], { phone: 'Phone call', sms: 'Text message', email: 'Email' });
export type Channel = (typeof CHANNEL.values)[number];

export const CONSENT_PURPOSE = labelled(['callback', 'support', 'appointment_reminders', 'marketing'], {
  callback: 'Requested callback',
  support: 'Support communication',
  appointment_reminders: 'Appointment reminders',
  marketing: 'Marketing',
});
export type ConsentPurpose = (typeof CONSENT_PURPOSE.values)[number];

export const CONSENT_SOURCE = labelled(['web_form', 'inbound_call', 'written', 'import', 'ghl', 'manual'], {
  web_form: 'Web form',
  inbound_call: 'Inbound call',
  written: 'Written authorization',
  import: 'Import',
  ghl: 'GoHighLevel',
  manual: 'Recorded by staff',
});

export const SUPPRESSION_REASON = labelled(['opt_out', 'dnc_request', 'invalid_contact', 'legal_hold', 'ghl_dnd'], {
  opt_out: 'Customer opted out',
  dnc_request: 'Do-not-contact request',
  invalid_contact: 'Invalid contact',
  legal_hold: 'Legal / compliance hold',
  ghl_dnd: 'DND in GoHighLevel',
});

export const CALL_DISPOSITION = labelled(
  [
    'answered',
    'no_answer',
    'voicemail',
    'callback_requested',
    'consultation_completed',
    'not_interested',
    'appointment_booked',
    'sale_completed',
    'invalid_number',
    'do_not_contact',
  ],
  {
    answered: 'Answered',
    no_answer: 'No answer',
    voicemail: 'Voicemail',
    callback_requested: 'Requested callback',
    consultation_completed: 'Consultation completed',
    not_interested: 'Not interested',
    appointment_booked: 'Appointment booked',
    sale_completed: 'Sale completed',
    invalid_number: 'Invalid number',
    do_not_contact: 'Do not contact',
  },
);
export type CallDisposition = (typeof CALL_DISPOSITION.values)[number];

export const PIPELINE_STAGE = labelled(
  [
    'new_inquiry',
    'eligibility_verified',
    'qualified',
    'callback_requested',
    'contacted',
    'appointment_scheduled',
    'consultation_completed',
    'offer_presented',
    'payment_pending',
    'closed_won',
    'closed_lost',
  ],
  {
    new_inquiry: 'New inquiry',
    eligibility_verified: 'Eligibility verified',
    qualified: 'Qualified',
    callback_requested: 'Callback requested',
    contacted: 'Contacted',
    appointment_scheduled: 'Appointment scheduled',
    consultation_completed: 'Consultation completed',
    offer_presented: 'Offer presented',
    payment_pending: 'Payment pending',
    closed_won: 'Closed won',
    closed_lost: 'Closed lost',
  },
);
export type PipelineStageKey = (typeof PIPELINE_STAGE.values)[number];

export const TASK_STATUS = labelled(['open', 'in_progress', 'done', 'cancelled'], {
  open: 'Open',
  in_progress: 'In progress',
  done: 'Done',
  cancelled: 'Cancelled',
});
export const TASK_TYPE = labelled(['general', 'callback', 'follow_up'], {
  general: 'General',
  callback: 'Callback',
  follow_up: 'Follow-up',
});
export const PRIORITY = labelled(['low', 'normal', 'high', 'urgent'], {
  low: 'Low',
  normal: 'Normal',
  high: 'High',
  urgent: 'Urgent',
});

export const APPOINTMENT_STATUS = labelled(['scheduled', 'confirmed', 'completed', 'cancelled', 'no_show'], {
  scheduled: 'Scheduled',
  confirmed: 'Confirmed',
  completed: 'Completed',
  cancelled: 'Cancelled',
  no_show: 'No-show',
});

export const TICKET_STATUS = labelled(
  ['open', 'assigned', 'in_progress', 'waiting_for_customer', 'resolved', 'closed', 'cancelled'],
  {
    open: 'Open',
    assigned: 'Assigned',
    in_progress: 'In progress',
    waiting_for_customer: 'Waiting for customer',
    resolved: 'Resolved',
    closed: 'Closed',
    cancelled: 'Cancelled',
  },
);

export const PAYMENT_STATUS = labelled(
  ['pending', 'authorized', 'paid', 'failed', 'refunded', 'partially_refunded', 'disputed'],
  {
    pending: 'Pending',
    authorized: 'Authorized',
    paid: 'Paid',
    failed: 'Failed',
    refunded: 'Refunded',
    partially_refunded: 'Partially refunded',
    disputed: 'Disputed',
  },
);
/** Where proof of a payment came from. Revenue metrics only count payments with one of these sources. */
export const PAYMENT_VERIFICATION = labelled(['ghl_api', 'processor_api', 'manual_verified'], {
  ghl_api: 'GoHighLevel API',
  processor_api: 'Payment processor',
  manual_verified: 'Verified by staff',
});

export const MEMBERSHIP_STATUS = labelled(['pending', 'active', 'past_due', 'cancelled', 'expired'], {
  pending: 'Pending',
  active: 'Active',
  past_due: 'Past due',
  cancelled: 'Cancelled',
  expired: 'Expired',
});
export const BILLING_INTERVAL = labelled(['one_time', 'month', 'year'], {
  one_time: 'One-time',
  month: 'Monthly',
  year: 'Annual',
});

export const SOURCE_KIND = labelled(
  ['website_form', 'callback_widget', 'marketplace', 'lead_api', 'referral', 'import', 'market_research'],
  {
    website_form: 'Website form',
    callback_widget: 'Callback request',
    marketplace: 'Marketplace',
    lead_api: 'Lead API',
    referral: 'Referral',
    import: 'Import',
    market_research: 'Market research (aggregate)',
  },
);
export const ACCESS_METHOD = labelled(['webhook', 'api', 'manual_review', 'file_import'], {
  webhook: 'Webhook',
  api: 'Official API',
  manual_review: 'Manual review',
  file_import: 'File import',
});
export const REVIEW_STATUS = labelled(['pending', 'approved', 'rejected'], {
  pending: 'Pending review',
  approved: 'Approved',
  rejected: 'Rejected',
});

export const WORKFLOW_TRIGGER = labelled(
  [
    'lead.created',
    'lead.assigned',
    'lead.status_changed',
    'lead.callback_requested',
    'appointment.scheduled',
    'appointment.completed',
    'payment.verified',
    'ticket.created',
    'ticket.resolved',
    'membership.renewal_due',
    'integration.failed',
    'customer.opted_out',
  ],
  {
    'lead.created': 'New eligible inquiry',
    'lead.assigned': 'Lead assigned',
    'lead.status_changed': 'Lead status changed',
    'lead.callback_requested': 'Callback requested',
    'appointment.scheduled': 'Appointment scheduled',
    'appointment.completed': 'Appointment completed',
    'payment.verified': 'Payment verified',
    'ticket.created': 'Ticket created',
    'ticket.resolved': 'Ticket resolved',
    'membership.renewal_due': 'Membership renewal due',
    'integration.failed': 'Integration failure',
    'customer.opted_out': 'Customer opted out',
  },
);
export type WorkflowTrigger = (typeof WORKFLOW_TRIGGER.values)[number];

export const WORKFLOW_ACTION = labelled(
  ['assign_agent', 'create_task', 'update_lead_status', 'add_tag', 'create_opportunity', 'notify', 'record_activity', 'sync_to_ghl'],
  {
    assign_agent: 'Assign agent',
    create_task: 'Create task',
    update_lead_status: 'Update lead status',
    add_tag: 'Add tag',
    create_opportunity: 'Create opportunity',
    notify: 'Send internal notification',
    record_activity: 'Record activity',
    sync_to_ghl: 'Sync to GoHighLevel',
  },
);
export type WorkflowActionType = (typeof WORKFLOW_ACTION.values)[number];
