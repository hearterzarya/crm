/**
 * Bootstrap (any environment): workspace, permission catalog, system roles, default pipeline, first owner.
 * Demo data (`--demo`): synthetic records for local development only. Refuses to run outside development/test.
 *
 *   pnpm db:seed                 bootstrap only
 *   pnpm db:seed -- --demo       bootstrap + synthetic demo data (development only)
 */
import { pathToFileURL } from 'node:url';
import { PERMISSIONS, PIPELINE_STAGE, SYSTEM_ROLES } from '@everthere/shared';
import { createPrisma, type Db } from '../src/db.js';
import { hashPassword } from '../src/lib/crypto.js';
import { DEFAULT_SETTINGS } from '../src/domain/settings.js';
import { DEFAULT_RULES, rescoreLead } from '../src/domain/scoring.js';

export async function bootstrap(db: Db, opts: { workspaceName: string; slug: string; ownerEmail?: string; ownerPassword?: string; ownerName?: string }) {
  for (const [key, description] of Object.entries(PERMISSIONS)) {
    await db.permission.upsert({ where: { key }, create: { key, description }, update: { description } });
  }
  const ws = await db.workspace.upsert({ where: { slug: opts.slug }, create: { name: opts.workspaceName, slug: opts.slug }, update: {} });
  for (const [key, def] of Object.entries(SYSTEM_ROLES)) {
    const role = await db.role.upsert({
      where: { workspaceId_key: { workspaceId: ws.id, key } },
      create: { workspaceId: ws.id, key, name: def.name, privileged: def.privileged, isSystem: true },
      update: { name: def.name, privileged: def.privileged },
    });
    // System role grants are only written on first creation; admins may customize them afterwards.
    if ((await db.rolePermission.count({ where: { roleId: role.id } })) === 0) {
      await db.rolePermission.createMany({ data: def.permissions.map((permissionKey) => ({ roleId: role.id, permissionKey })) });
    }
  }
  const pipeline = await db.pipeline.upsert({
    where: { workspaceId_name: { workspaceId: ws.id, name: 'Sales' } },
    create: { workspaceId: ws.id, name: 'Sales', isDefault: true },
    update: {},
  });
  for (const [position, key] of PIPELINE_STAGE.values.entries()) {
    await db.pipelineStage.upsert({ where: { pipelineId_key: { pipelineId: pipeline.id, key } }, create: { pipelineId: pipeline.id, key, name: PIPELINE_STAGE.labels[key], position }, update: { position } });
  }
  await db.systemSetting.upsert({ where: { workspaceId_key: { workspaceId: ws.id, key: 'business' } }, create: { workspaceId: ws.id, key: 'business', value: { ...DEFAULT_SETTINGS, businessName: opts.workspaceName } }, update: {} });
  if (!(await db.scoringRuleSet.findFirst({ where: { workspaceId: ws.id } }))) {
    await db.scoringRuleSet.create({ data: { workspaceId: ws.id, version: 1, rules: DEFAULT_RULES, isActive: true } });
  }
  if ((await db.user.count({ where: { workspaceId: ws.id } })) === 0) {
    if (!opts.ownerEmail || !opts.ownerPassword) throw new Error('Set BOOTSTRAP_OWNER_EMAIL and BOOTSTRAP_OWNER_PASSWORD to create the first owner');
    const owner = await db.user.create({ data: { workspaceId: ws.id, email: opts.ownerEmail.toLowerCase(), name: opts.ownerName ?? 'Owner', passwordHash: await hashPassword(opts.ownerPassword) } });
    const role = await db.role.findUniqueOrThrow({ where: { workspaceId_key: { workspaceId: ws.id, key: 'owner' } } });
    await db.userRole.create({ data: { userId: owner.id, roleId: role.id } });
  }
  return ws;
}

/** Synthetic records. Names are prefixed "Demo", emails use example.com and phones the 555-01xx fictional range. */
async function demo(db: Db, workspaceId: string, password: string) {
  if (await db.customer.count({ where: { workspaceId } })) {
    console.log('Demo data skipped: workspace already has customers');
    return;
  }
  const roles = Object.fromEntries((await db.role.findMany({ where: { workspaceId } })).map((r) => [r.key, r.id]));
  const hash = await hashPassword(password);
  const people = [
    ['manager@example.com', 'Demo Sales Manager', 'sales_manager'],
    ['agent1@example.com', 'Demo Agent One', 'sales_agent'],
    ['agent2@example.com', 'Demo Agent Two', 'sales_agent'],
    ['support@example.com', 'Demo Support', 'support_agent'],
    ['marketing@example.com', 'Demo Marketing', 'marketing_manager'],
  ] as const;
  const users: Record<string, string> = {};
  for (const [email, name, role] of people) {
    const u = await db.user.create({ data: { workspaceId, email, name, passwordHash: hash } });
    await db.userRole.create({ data: { userId: u.id, roleId: roles[role]! } });
    users[email] = u.id;
  }
  const web = await db.leadSource.create({ data: { workspaceId, name: 'Website form (demo)', kind: 'website_form', accessMethod: 'webhook', authorizationStatus: 'approved', termsReviewStatus: 'approved', officialUrl: 'https://www.everthereit.com', permittedFields: ['name', 'phone', 'email', 'service', 'problem'] } });
  const callback = await db.leadSource.create({ data: { workspaceId, name: 'Callback widget (demo)', kind: 'callback_widget', accessMethod: 'webhook', authorizationStatus: 'approved', termsReviewStatus: 'approved' } });
  await db.leadSource.create({ data: { workspaceId, name: 'Marketplace (demo, unapproved)', kind: 'marketplace', accessMethod: 'manual_review', notes: 'No approved API; manual review only' } });
  const campaign = await db.campaign.create({ data: { workspaceId, sourceId: web.id, name: 'Search ads (demo)', channel: 'search' } });
  const plan = await db.servicePlan.create({ data: { workspaceId, name: 'Demo one-time fix', kind: 'one_time_service', billingInterval: 'one_time', priceMinor: 9900 } });
  const membershipPlan = await db.servicePlan.create({ data: { workspaceId, name: 'Demo monthly support', kind: 'membership', billingInterval: 'month', priceMinor: 2900 } });
  const pipeline = await db.pipeline.findFirstOrThrow({ where: { workspaceId, isDefault: true } });
  const services = ['printer_connectivity', 'wifi', 'slow_computer', 'email_setup', 'new_computer_setup', 'windows_issues'];
  const states = ['FL', 'TX', 'NY', 'CA', 'OH', 'AZ'];
  const agents = [users['agent1@example.com']!, users['agent2@example.com']!];
  const now = Date.now();

  for (let i = 0; i < 36; i++) {
    const state = states[i % states.length]!;
    const tz = { FL: 'America/New_York', TX: 'America/Chicago', NY: 'America/New_York', CA: 'America/Los_Angeles', OH: 'America/New_York', AZ: 'America/Phoenix' }[state]!;
    const createdAt = new Date(now - (i % 28) * 864e5 - (i % 7) * 3600_000);
    const c = await db.customer.create({ data: { workspaceId, firstName: 'Demo', lastName: `Customer ${String(i + 1).padStart(2, '0')}`, state, timezone: tz, createdAt } });
    await db.customerContactMethod.create({ data: { workspaceId, customerId: c.id, type: 'phone', value: `+1${['212', '312', '415', '602', '713', '305'][i % 6]}55501${String(i % 100).padStart(2, '0')}`, isPrimary: true, verifiedAt: i % 3 ? createdAt : null } });
    await db.customerContactMethod.create({ data: { workspaceId, customerId: c.id, type: 'email', value: `demo.customer${i + 1}@example.com`, isPrimary: true } });
    const consented = i % 5 !== 4;
    if (consented) {
      await db.consentRecord.create({ data: { workspaceId, customerId: c.id, channel: 'phone', purpose: 'callback', status: 'granted', source: 'web_form', evidence: 'Synthetic demo consent (web form)', capturedAt: createdAt } });
    }
    const origin = i % 4 === 0 ? 'callback_request' : i % 9 === 0 ? 'import' : 'customer_inquiry';
    const stage = PIPELINE_STAGE.values[i % 11]!;
    const leadStatus = stage === 'eligibility_verified' ? 'qualified' : stage;
    const lead = await db.lead.create({
      data: {
        workspaceId, customerId: c.id, origin, status: consented ? leadStatus : 'pending_verification', sourceId: i % 4 === 0 ? callback.id : i % 3 === 0 ? null : web.id, campaignId: i % 2 ? campaign.id : null,
        requestedService: services[i % services.length]!, problemDescription: 'Synthetic demo request', callbackRequested: origin === 'callback_request',
        assignedToId: consented && i % 3 !== 0 ? agents[i % 2] : null, createdAt, lastInteractionAt: createdAt,
      },
    });
    await rescoreLead(db, workspaceId, lead.id, 'initial');
    if (origin === 'callback_request' && consented && ['new_inquiry', 'callback_requested', 'qualified'].includes(leadStatus)) {
      await db.task.create({ data: { workspaceId, title: 'Call back Demo customer', type: 'callback', priority: 'high', dueAt: new Date(now + (i % 3) * 3600_000), customerId: c.id, leadId: lead.id, assigneeId: lead.assignedToId } });
    }
    if (!consented || i % 2) continue;
    const value = [9900, 14900, 19900][i % 3]!;
    const opp = await db.opportunity.create({
      data: { workspaceId, customerId: c.id, leadId: lead.id, pipelineId: pipeline.id, stageKey: stage, status: stage === 'closed_won' ? 'won' : stage === 'closed_lost' ? 'lost' : 'open', name: `Demo ${services[i % services.length]}`, valueMinor: value, assignedToId: agents[i % 2], createdAt, stageEnteredAt: new Date(createdAt.getTime() + 864e5), closedAt: ['closed_won', 'closed_lost'].includes(stage) ? new Date(createdAt.getTime() + 2 * 864e5) : null, lostReason: stage === 'closed_lost' ? 'Chose another provider' : null },
    });
    await db.opportunityStageHistory.create({ data: { opportunityId: opp.id, toStage: 'new_inquiry', changedAt: createdAt } });
    if (stage !== 'new_inquiry') await db.opportunityStageHistory.create({ data: { opportunityId: opp.id, fromStage: 'new_inquiry', toStage: stage, changedAt: new Date(createdAt.getTime() + 864e5) } });
    await db.callActivity.create({ data: { workspaceId, customerId: c.id, leadId: lead.id, agentId: agents[i % 2], direction: 'outbound', disposition: ['answered', 'no_answer', 'voicemail', 'consultation_completed', 'appointment_booked'][i % 5]!, startedAt: new Date(createdAt.getTime() + 2 * 3600_000), durationSec: 120 + i * 13 } });
    if (stage === 'closed_won') {
      await db.payment.create({ data: { workspaceId, customerId: c.id, opportunityId: opp.id, servicePlanId: plan.id, serviceName: plan.name, amountMinor: value, status: 'paid', paidAt: new Date(createdAt.getTime() + 2 * 864e5), processor: 'demo', externalTransactionId: `demo_txn_${i}`, verificationSource: 'manual_verified', verificationNote: 'Synthetic demo payment' } });
      await db.membership.create({ data: { workspaceId, customerId: c.id, planId: membershipPlan.id, status: 'active', startsAt: createdAt, renewsAt: new Date(createdAt.getTime() + 30 * 864e5) } });
    }
    if (i % 6 === 0) {
      await db.appointment.create({ data: { workspaceId, customerId: c.id, leadId: lead.id, agentId: agents[i % 2]!, title: 'Remote support session', startsAt: new Date(now + (i + 1) * 3600_000 * 5), endsAt: new Date(now + (i + 1) * 3600_000 * 5 + 45 * 60_000), timezone: tz } });
    }
    if (i % 7 === 0) {
      const t = await db.supportTicket.create({ data: { workspaceId, number: 1001 + i, customerId: c.id, category: services[i % services.length]!, issueSummary: 'Demo: printer offline after update', priority: 'normal', status: i % 14 === 0 ? 'resolved' : 'open', assignedToId: users['support@example.com'], resolution: i % 14 === 0 ? 'Reinstalled driver' : null, resolvedAt: i % 14 === 0 ? new Date() : null, satisfactionScore: i % 14 === 0 ? 5 : null } });
      await db.ticketEvent.create({ data: { ticketId: t.id, type: 'created', toValue: 'open' } });
    }
  }
  for (let d = 0; d < 28; d += 7) {
    await db.acquisitionSpend.create({ data: { workspaceId, campaignId: campaign.id, spentOn: new Date(now - d * 864e5), amountMinor: 25000, note: 'Synthetic demo spend' } });
  }
  await db.systemSetting.upsert({ where: { workspaceId_key: { workspaceId, key: 'demo_data' } }, create: { workspaceId, key: 'demo_data', value: true }, update: { value: true } });
  console.log('Demo data created (synthetic, clearly labelled).');
}

async function main() {
  const env = process.env.APP_ENV ?? 'development';
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const db = createPrisma(url);
  try {
    const ws = await bootstrap(db, {
      workspaceName: process.env.BOOTSTRAP_WORKSPACE_NAME ?? 'everThere',
      slug: process.env.BOOTSTRAP_WORKSPACE_SLUG ?? 'everthere',
      ownerEmail: process.env.BOOTSTRAP_OWNER_EMAIL,
      ownerPassword: process.env.BOOTSTRAP_OWNER_PASSWORD,
      ownerName: process.env.BOOTSTRAP_OWNER_NAME,
    });
    console.log(`Bootstrap complete for workspace "${ws.slug}".`);
    if (process.argv.includes('--demo')) {
      if (!['development', 'test'].includes(env)) throw new Error(`Refusing to create demo data with APP_ENV=${env}`);
      if (!process.env.DEMO_USER_PASSWORD) throw new Error('Set DEMO_USER_PASSWORD for the demo team accounts');
      await demo(db, ws.id, process.env.DEMO_USER_PASSWORD);
    }
  } finally {
    await db.$disconnect();
  }
}

// Run only when executed directly, not when imported (tests and the e2e seed import `bootstrap`).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
