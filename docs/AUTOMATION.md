# Automation

Internal "when this happens, if these conditions hold, do these things" workflows. The engine lives in
`apps/api/src/domain/workflows.ts`; the editor is the Automation page. Workflows act inside the CRM; they never
call, text or email a customer.

## Model

- **Workflow**: name, trigger, status (`draft`, `active`, `paused`), hourly run limit (default 200).
- **Version**: each save creates a new draft version of the definition. **Publish** makes the latest version the
  one that runs; earlier versions stay listed for reference. A running workflow keeps using its published
  version while a newer draft is edited.
- **Execution**: one row per workflow per triggering event, with the context snapshot, a step-by-step log,
  status (`succeeded`, `failed`, `skipped`) and any error. Failed runs can be retried from the run list.

## Triggers

| Trigger | Fires when |
| --- | --- |
| `lead.created` | A new eligible inquiry is recorded |
| `lead.assigned` | A lead is assigned to an agent |
| `lead.status_changed` | A lead's status changes (including by another workflow) |
| `lead.callback_requested` | A customer asks for a callback |
| `appointment.scheduled` / `appointment.completed` | Appointment booked / marked completed |
| `payment.verified` | A payment is recorded with verification |
| `ticket.created` / `ticket.resolved` | Support ticket opened / resolved |
| `membership.renewal_due` | Daily schedule finds a membership nearing renewal |
| `integration.failed` | A GHL job fails permanently |
| `customer.opted_out` | A customer opts out (any channel) |

## Conditions

All conditions must hold (AND). Up to 20 per workflow. Operators: `eq`, `neq`, `in`, `is_set`, `is_not_set`.

Fields: `lead.status`, `lead.origin`, `lead.requestedService`, `lead.sourceId`, `lead.assignedToId`,
`lead.callbackRequested`, `eligibility.phone` (the full eligibility check, evaluated at run time),
`appointment.status`, `payment.status`, `membership.status`, `context.businessHours` (inside configured
calling hours in the business time zone).

There is deliberately no condition on age, retirement, technical skill or any proxy for vulnerability.

## Actions

Up to 10 per workflow, run in order inside one database transaction.

| Action | Parameters | Effect |
| --- | --- | --- |
| `assign_agent` | agent | Assigns the lead to that agent |
| `create_task` | title, task type, priority, due in hours (default 24) | Creates a task for the lead |
| `update_lead_status` | status | Changes the lead status (can fire `lead.status_changed`) |
| `add_tag` | tag | Adds a tag to the customer (sent to GHL with the next contact push) |
| `create_opportunity` | name | Opens an opportunity in New inquiry, unless the lead already has an open one |
| `notify` | to (lead owner, managers, or a user), title, body | Internal notification in the CRM |
| `record_activity` | note | Records the note as an audited activity on the lead or customer |
| `sync_to_ghl` | — | Queues a contact push (still subject to `GHL_WRITES_ENABLED` and sync toggles) |

## Safety

- **Idempotent**: each triggering event has a key; a workflow version runs at most once per key, so retries and
  duplicate events do not double-act.
- **Loop protection**: workflow-caused triggers carry a depth; beyond 3 levels they are skipped.
- **Rate limit**: past the hourly run limit, executions are recorded as skipped with the reason.
- **Kill switch**: System settings → Business → "Pause all automation workflows" stops every workflow at once.
- **Test run**: the Test dialog runs the latest version (draft or published) against a chosen lead or customer
  as a dry run: conditions are evaluated and actions are described, but nothing is changed. The test itself is
  logged as a test execution.
- Every publish, pause and resume is audited.

## Examples

- *Callback within hours*: trigger `lead.callback_requested`; conditions `eligibility.phone eq true`,
  `context.businessHours eq true`; actions `create_task` ("Call back", due in 1 hour), `notify` the manager.
- *Unassigned new lead*: trigger `lead.created`; condition `lead.assignedToId is_not_set`; action
  `assign_agent`.
- *Renewal reminder*: trigger `membership.renewal_due`; action `create_task`. The customer
  is contacted by a person, through GHL, after the eligibility check.
