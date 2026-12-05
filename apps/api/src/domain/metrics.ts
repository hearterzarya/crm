import type { Tx } from '../db.js';

/**
 * Business metrics. Every KPI carries its numerator, denominator and definition so the UI can show
 * how a figure was produced, and returns null (shown as "Not available") instead of guessing.
 * Revenue comes only from payment rows, which exist only once verified (see payments routes / GHL verification).
 */

export type Range = { from: Date; to: Date };
export type Kpi = {
  key: string;
  label: string;
  unit: 'money' | 'ratio' | 'count';
  value: number | null;
  numerator: number | null;
  denominator: number | null;
  definition: string;
  note?: string;
};

export const CUSTOMER_INITIATED = ['customer_inquiry', 'callback_request'] as const;
export const QUALIFIED_STATUSES = ['qualified', 'contacted', 'appointment_scheduled', 'consultation_completed', 'offer_presented', 'payment_pending', 'closed_won'] as const;
const COLLECTED = ['paid', 'partially_refunded', 'refunded', 'disputed'];

export function ratio(numerator: number | null, denominator: number | null): number | null {
  if (numerator == null || denominator == null || denominator === 0) return null;
  return numerator / denominator;
}

/** Integer division of money that stays in minor units; null when the denominator is zero or unknown. */
export function moneyPer(totalMinor: number | null, count: number | null): number | null {
  if (totalMinor == null || count == null || count === 0) return null;
  return Math.round(totalMinor / count);
}

export async function revenueTotals(db: Tx, ws: string, r: Range) {
  const [gross] = await db.$queryRaw<{ total: bigint | null; n: bigint }[]>`
    SELECT SUM("amountMinor") AS total, COUNT(*) AS n FROM payments
    WHERE "workspaceId" = ${ws}::uuid AND status = ANY(${COLLECTED}) AND "paidAt" >= ${r.from} AND "paidAt" < ${r.to}`;
  const refunds = await db.$queryRaw<{ kind: string; total: bigint }[]>`
    SELECT kind, SUM("amountMinor") AS total FROM refunds
    WHERE "workspaceId" = ${ws}::uuid AND "occurredAt" >= ${r.from} AND "occurredAt" < ${r.to} GROUP BY kind`;
  const grossMinor = Number(gross?.total ?? 0);
  const refundMinor = Number(refunds.find((x) => x.kind === 'refund')?.total ?? 0);
  const chargebackMinor = Number(refunds.find((x) => x.kind === 'chargeback')?.total ?? 0);
  return { grossMinor, refundMinor, chargebackMinor, netMinor: grossMinor - refundMinor - chargebackMinor, payments: Number(gross?.n ?? 0) };
}

/**
 * Recognized revenue: one-time services are recognized when paid; annual plans are recognized evenly over
 * the 365 days after payment; monthly plans over 30 days. Refunds reduce recognized revenue when they occur.
 */
export async function recognizedRevenue(db: Tx, ws: string, r: Range) {
  const lookback = new Date(r.from.getTime() - 366 * 864e5);
  const rows = await db.$queryRaw<{ amount: number; paidAt: Date; interval: string | null }[]>`
    SELECT p."amountMinor" AS amount, p."paidAt" AS "paidAt", sp."billingInterval" AS interval
    FROM payments p LEFT JOIN service_plans sp ON sp.id = p."servicePlanId"
    WHERE p."workspaceId" = ${ws}::uuid AND p.status = ANY(${COLLECTED}) AND p."paidAt" >= ${lookback} AND p."paidAt" < ${r.to}`;
  let total = 0;
  for (const p of rows) {
    const days = p.interval === 'year' ? 365 : p.interval === 'month' ? 30 : 0;
    if (days === 0) {
      if (p.paidAt >= r.from) total += p.amount;
      continue;
    }
    const start = p.paidAt.getTime();
    const end = start + days * 864e5;
    const overlap = Math.max(0, Math.min(end, r.to.getTime()) - Math.max(start, r.from.getTime()));
    total += Math.round((p.amount * overlap) / (days * 864e5));
  }
  const { refundMinor, chargebackMinor } = await revenueTotals(db, ws, r);
  return total - refundMinor - chargebackMinor;
}

/** MRR counts only monthly plans; annual plans are reported as annual contract value, never folded into MRR. */
export async function subscriptionMetrics(db: Tx, ws: string) {
  const rows = await db.$queryRaw<{ interval: string; total: bigint; n: bigint }[]>`
    SELECT sp."billingInterval" AS interval, SUM(sp."priceMinor") AS total, COUNT(*) AS n
    FROM memberships m JOIN service_plans sp ON sp.id = m."planId"
    WHERE m."workspaceId" = ${ws}::uuid AND m.status = 'active' GROUP BY sp."billingInterval"`;
  const monthly = rows.find((x) => x.interval === 'month');
  const annual = rows.find((x) => x.interval === 'year');
  return {
    mrrMinor: Number(monthly?.total ?? 0),
    annualContractValueMinor: Number(annual?.total ?? 0),
    activeMemberships: rows.reduce((s, x) => s + Number(x.n), 0),
  };
}

export async function acquisitionKpis(db: Tx, ws: string, r: Range, tz: string, opts: { sourceId?: string; campaignId?: string } = {}): Promise<Kpi[]> {
  const sourceFilter = opts.sourceId ?? null;
  const campaignFilter = opts.campaignId ?? null;
  const [counts] = await db.$queryRaw<{ eligible: bigint; qualified: bigint }[]>`
    SELECT
      COUNT(*) FILTER (WHERE status NOT IN ('duplicate', 'ineligible')) AS eligible,
      COUNT(*) FILTER (WHERE status::text = ANY(${[...QUALIFIED_STATUSES]})) AS qualified
    FROM leads
    WHERE "workspaceId" = ${ws}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to}
      AND origin::text = ANY(${[...CUSTOMER_INITIATED]})
      AND (${sourceFilter}::uuid IS NULL OR "sourceId" = ${sourceFilter}::uuid)
      AND (${campaignFilter}::uuid IS NULL OR "campaignId" = ${campaignFilter}::uuid)`;
  const [spend] = await db.$queryRaw<{ total: bigint | null; n: bigint }[]>`
    SELECT SUM(s."amountMinor") AS total, COUNT(*) AS n FROM acquisition_spend s JOIN campaigns c ON c.id = s."campaignId"
    WHERE s."workspaceId" = ${ws}::uuid
      AND s."spentOn" >= (${r.from}::timestamptz AT TIME ZONE ${tz})::date AND s."spentOn" < (${r.to}::timestamptz AT TIME ZONE ${tz})::date
      AND (${sourceFilter}::uuid IS NULL OR c."sourceId" = ${sourceFilter}::uuid)
      AND (${campaignFilter}::uuid IS NULL OR c.id = ${campaignFilter}::uuid)`;
  // New paying customers: first collected payment ever falls inside the range.
  const [paying] = await db.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM (
      SELECT p."customerId", MIN(p."paidAt") AS first_paid FROM payments p
      WHERE p."workspaceId" = ${ws}::uuid AND p.status = ANY(${COLLECTED}) GROUP BY p."customerId"
    ) f
    WHERE f.first_paid >= ${r.from} AND f.first_paid < ${r.to}
      AND (${sourceFilter}::uuid IS NULL AND ${campaignFilter}::uuid IS NULL OR EXISTS (
        SELECT 1 FROM leads l WHERE l."customerId" = f."customerId"
          AND (${sourceFilter}::uuid IS NULL OR l."sourceId" = ${sourceFilter}::uuid)
          AND (${campaignFilter}::uuid IS NULL OR l."campaignId" = ${campaignFilter}::uuid)))`;
  // Cohort conversion: eligible leads created in range whose customer later paid.
  const [converted] = await db.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(DISTINCT l.id) AS n FROM leads l
    WHERE l."workspaceId" = ${ws}::uuid AND l."createdAt" >= ${r.from} AND l."createdAt" < ${r.to}
      AND l.origin::text = ANY(${[...CUSTOMER_INITIATED]}) AND l.status NOT IN ('duplicate', 'ineligible')
      AND (${sourceFilter}::uuid IS NULL OR l."sourceId" = ${sourceFilter}::uuid)
      AND (${campaignFilter}::uuid IS NULL OR l."campaignId" = ${campaignFilter}::uuid)
      AND EXISTS (SELECT 1 FROM payments p WHERE p."customerId" = l."customerId" AND p.status = ANY(${COLLECTED}) AND p."paidAt" >= l."createdAt")`;
  // Attributed revenue: collected in range from customers who have a lead attributed to a campaign (or the filtered source/campaign).
  const [attributed] = await db.$queryRaw<{ total: bigint | null }[]>`
    SELECT SUM(p."amountMinor") AS total FROM payments p
    WHERE p."workspaceId" = ${ws}::uuid AND p.status = ANY(${COLLECTED}) AND p."paidAt" >= ${r.from} AND p."paidAt" < ${r.to}
      AND EXISTS (SELECT 1 FROM leads l WHERE l."customerId" = p."customerId" AND l."campaignId" IS NOT NULL
        AND (${sourceFilter}::uuid IS NULL OR l."sourceId" = ${sourceFilter}::uuid)
        AND (${campaignFilter}::uuid IS NULL OR l."campaignId" = ${campaignFilter}::uuid))`;

  const eligible = Number(counts?.eligible ?? 0);
  const qualified = Number(counts?.qualified ?? 0);
  const spendMinor = Number(spend?.n ?? 0) > 0 ? Number(spend?.total ?? 0) : null;
  const newPaying = Number(paying?.n ?? 0);
  const conv = Number(converted?.n ?? 0);
  const attributedMinor = Number(attributed?.total ?? 0);
  const noSpend = spendMinor == null ? 'No acquisition spend recorded for this period' : undefined;

  return [
    { key: 'eligible_inquiries', label: 'Eligible inquiries', unit: 'count', value: eligible, numerator: eligible, denominator: null, definition: 'Customer-initiated leads (inquiry or callback request) created in the period, excluding duplicates and ineligible leads.' },
    { key: 'qualified_leads', label: 'Qualified leads', unit: 'count', value: qualified, numerator: qualified, denominator: null, definition: 'Eligible inquiries in the period whose current status is Qualified or later in the sales process.' },
    { key: 'cost_per_lead', label: 'Cost per lead', unit: 'money', value: moneyPer(spendMinor, eligible), numerator: spendMinor, denominator: eligible, definition: 'Acquisition spend in the period ÷ eligible inquiries in the period.', note: noSpend },
    { key: 'cost_per_qualified_lead', label: 'Cost per qualified lead', unit: 'money', value: moneyPer(spendMinor, qualified), numerator: spendMinor, denominator: qualified, definition: 'Acquisition spend in the period ÷ qualified leads in the period.', note: noSpend },
    { key: 'new_paying_customers', label: 'New paying customers', unit: 'count', value: newPaying, numerator: newPaying, denominator: null, definition: "Customers whose first verified, collected payment falls in the period." },
    { key: 'cac', label: 'Customer acquisition cost', unit: 'money', value: moneyPer(spendMinor, newPaying), numerator: spendMinor, denominator: newPaying, definition: 'Acquisition spend in the period ÷ new paying customers in the period.', note: noSpend },
    { key: 'lead_to_sale', label: 'Lead-to-sale conversion', unit: 'ratio', value: ratio(conv, eligible), numerator: conv, denominator: eligible, definition: 'Of the eligible inquiries created in the period, the share whose customer has since made a verified payment.' },
    { key: 'roas', label: 'Return on ad spend', unit: 'ratio', value: ratio(attributedMinor, spendMinor), numerator: attributedMinor, denominator: spendMinor, definition: 'Verified revenue collected in the period from campaign-attributed customers ÷ acquisition spend. ROAS is not profit.', note: noSpend },
  ];
}

/** Day buckets in the business time zone, so "today" means the business's today. */
export async function dailySeries(db: Tx, ws: string, r: Range, tz: string, kind: 'leads' | 'revenue') {
  const rows =
    kind === 'leads'
      ? await db.$queryRaw<{ day: string; v: bigint }[]>`
          SELECT to_char(("createdAt" AT TIME ZONE ${tz})::date, 'YYYY-MM-DD') AS day, COUNT(*) AS v FROM leads
          WHERE "workspaceId" = ${ws}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1`
      : await db.$queryRaw<{ day: string; v: bigint }[]>`
          SELECT day, SUM(v) AS v FROM (
            SELECT to_char(("paidAt" AT TIME ZONE ${tz})::date, 'YYYY-MM-DD') AS day, SUM("amountMinor") AS v FROM payments
            WHERE "workspaceId" = ${ws}::uuid AND status = ANY(${COLLECTED}) AND "paidAt" >= ${r.from} AND "paidAt" < ${r.to} GROUP BY 1
            UNION ALL
            SELECT to_char(("occurredAt" AT TIME ZONE ${tz})::date, 'YYYY-MM-DD'), -SUM("amountMinor") FROM refunds
            WHERE "workspaceId" = ${ws}::uuid AND "occurredAt" >= ${r.from} AND "occurredAt" < ${r.to} GROUP BY 1
          ) x GROUP BY day`;
  const map = new Map(rows.map((x) => [x.day, Number(x.v)]));
  const days = await db.$queryRaw<{ day: string }[]>`
    SELECT to_char(d, 'YYYY-MM-DD') AS day FROM generate_series((${r.from}::timestamptz AT TIME ZONE ${tz})::date, ((${r.to}::timestamptz - interval '1 ms') AT TIME ZONE ${tz})::date, interval '1 day') d`;
  return days.map(({ day }) => ({ day, value: map.get(day) ?? 0 }));
}
