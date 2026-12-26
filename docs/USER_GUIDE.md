# User guide

For staff using everThere CRM day to day. What you see depends on your role; if a section is missing from the
menu, your role does not include it — ask an administrator.

## Signing in

Use your work email and password. Owners and administrators also enter a 6-digit code from an authenticator
app (Google Authenticator, Microsoft Authenticator, 1Password and similar); you are asked to set this up the
first time. Five wrong passwords lock the account for 15 minutes. You are signed out after 60 minutes of
inactivity.

**Ctrl+K** (Cmd+K on a Mac) opens search from anywhere: type a name, phone number, email or ticket number.

## The golden rule: check before you contact

Before calling anyone, press **Call** on their record (or use the Calling queue). The CRM checks that they
asked to be contacted, are not on the Do Not Contact list, are in our service area, want a service we offer,
and that it is within calling hours **in their time zone**. Every failed check is listed in plain words. If it
says no, do not call. If eligible, the button opens the contact in GoHighLevel, where you place the call. After
the call, log the outcome in the CRM.

If a customer asks not to be contacted, open their record and press **Opt out** straight away. This stops all
contact from the CRM and marks them Do Not Disturb in GoHighLevel.

## Everyday work

- **All leads**: new inquiries. Filter by status, source, agent or date; click a row to open it. Managers can
  select several and assign them (only eligible leads are assigned).
- **Customers**: the full picture of a person — contact details, consent history, opportunities, calls,
  appointments, tickets, payments and notes in one timeline.
- **Sales pipeline**: drag a card or use "Move to…". If a move is not allowed yet, the message says what is
  missing (for example, a completed consultation before Closed Won). Closing as lost asks for a reason.
- **Calling activity**: the queue of people you may call now, and the history of logged calls.
- **Appointments**: the week view in the business time zone. Click one to edit it or record the outcome.
- **Tasks**: your to-do list. Tick to complete.
- **Support tickets**: open a ticket from a customer record or the Tickets page. If you help a customer through
  a remote session, tick "Customer authorized a remote session" and add a note. The CRM never connects to a
  customer's computer.

## Money

- **Payments**: record a payment only when the money has actually been received. You must enter the processor
  (for example Stripe) and its transaction ID, plus how you verified it. Never write card numbers, security
  codes or bank passwords anywhere in the CRM. Closing a sale does not record a payment.
- **Memberships**: who is on which plan and when it renews.

## For managers and administrators

- **Campaigns and lead sources**: each website form is a source. A new source must be reviewed before it can
  accept inquiries; its signing secret is shown once — give it to whoever maintains the website.
- **Automation**: "when X happens, if Y, do Z" rules. Use **Test** before publishing. System settings has a
  switch that pauses all automation at once.
- **Reports and analytics**: pick a report and date range; export to CSV, Excel or PDF. Exports are logged.
- **Import and export**: upload a spreadsheet, map its columns, review the dry run, then confirm. Say where the
  list came from and on what basis the people agreed to be contacted.
- **Smart Lead Refinery** (Data Intelligence): upload a large CSV or Excel database and get a short list of
  people who asked for computer help and agreed to be contacted. Choose **Upload database**, check the columns it
  recognized, and press **Refine database**; nothing else is required. You get a cleaned copy of the whole
  database and reports straight away. To download the qualified leads or push them to GoHighLevel, describe where
  the database came from and confirm you may use it (**Declare the data source**). If the file lacks the columns
  needed to prove a lead (for example consent or the service requested), the page says which, and no lead is
  produced. Mapping and rule changes are optional, under **Advanced settings**. Records without documented permission wait in **Authorization review**: approve them only
  if you have evidence outside the file (for example, a recorded inbound call). If fewer leads qualify than you
  asked for, the shortfall is shown; nothing is added to fill it. Pushing to GoHighLevel creates contacts only
  and needs a check of the location's workflows first. Details: [LEAD_REFINERY.md](LEAD_REFINERY.md).
- **Team management**: invite people, assign roles, unlock accounts, reset authenticator apps.
- **GoHighLevel integration**: connection, mappings, sync jobs and webhooks. See the integration guide before
  changing anything here.
- **Audit logs**: who did what and when. Entries cannot be changed or deleted.
- **System settings**: business hours, services offered, service area, lead scoring, the suppression list,
  sync conflicts and system health.

## When something goes wrong

Error messages include a reference code. Send it, with what you were doing, to an administrator. If a page
shows "This could not be loaded", press Retry; if it keeps happening, report it.
