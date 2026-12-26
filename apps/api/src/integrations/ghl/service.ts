import { ghlSyncSettingsInput, PIPELINE_STAGE, type PipelineStageKey } from '@everthere/shared';
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Config } from '../../config.js';
import type { Tx } from '../../db.js';
import { decryptSecret } from '../../lib/crypto.js';
import { GhlClient, GhlError } from './client.js';

export type SyncSettings = z.infer<typeof ghlSyncSettingsInput> & { contactUrlTemplate?: string };
export type Connection = NonNullable<Awaited<ReturnType<typeof loadConnection>>>;

export const loadConnection = (db: Tx, workspaceId: string) =>
  db.integrationConnection.findUnique({ where: { workspaceId_provider: { workspaceId, provider: 'ghl' } } });

export function syncSettings(conn: { settings: Prisma.JsonValue }): SyncSettings {
  const parsed = ghlSyncSettingsInput.safeParse(conn.settings ?? {});
  return { ...(parsed.success ? parsed.data : ghlSyncSettingsInput.parse({ pipelineId: null })), contactUrlTemplate: (conn.settings as { contactUrlTemplate?: string })?.contactUrlTemplate };
}

export function clientFor(conn: { secretEnc: string | null }, config: Config, fetchImpl?: typeof fetch) {
  if (!conn.secretEnc) throw new GhlError('config', 'No GoHighLevel token configured');
  return new GhlClient({ token: decryptSecret(conn.secretEnc, config.ENCRYPTION_KEY), baseUrl: config.GHL_API_BASE_URL, fetchImpl });
}

type Probe = { scope: string; feature: string; status: 'ok' | 'missing' | 'error' | 'not_tested'; detail?: string };

/**
 * Non-destructive connection test. "Connected" is reported only when GHL answered an authorized request
 * for the configured location. Write scopes cannot be proven without writing, so they are reported as not tested.
 */
export async function testConnection(db: Tx, config: Config, workspaceId: string, fetchImpl?: typeof fetch) {
  const conn = await loadConnection(db, workspaceId);
  if (!conn?.secretEnc || !conn.locationId) {
    return { status: 'not_configured' as const, message: 'Add a Private Integration token and Location ID first', probes: [] as Probe[] };
  }
  const client = clientFor(conn, config, fetchImpl);
  const probes: Probe[] = [];
  let status: string;
  let message: string;
  let location: { name: string; timezone?: string; companyId?: string } | null = null;

  try {
    location = (await client.getLocation(conn.locationId)).location;
    probes.push({ scope: 'locations.readonly', feature: 'Location details', status: 'ok' });
  } catch (err) {
    const e = err as GhlError;
    const map: Partial<Record<string, [string, string]>> = {
      unauthorized: ['invalid_credentials', 'GoHighLevel rejected the token. It may be wrong, rotated or expired.'],
      forbidden: ['permission_missing', 'The token cannot read this location. Check the Location ID and that the token has locations.readonly.'],
      not_found: ['invalid_location', 'GoHighLevel did not recognise this Location ID.'],
      bad_request: ['invalid_location', 'GoHighLevel did not accept this Location ID.'],
      rate_limited: ['rate_limited', 'GoHighLevel rate limit reached. Try again shortly.'],
    };
    [status, message] = map[e.kind] ?? ['failed', e.message];
    await record(db, conn.id, status, message, probes, null);
    return { status, message, probes };
  }

  const tryProbe = async (scope: string, feature: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      probes.push({ scope, feature, status: 'ok' });
    } catch (err) {
      const e = err as GhlError;
      probes.push({ scope, feature, status: e.kind === 'forbidden' || e.kind === 'unauthorized' ? 'missing' : 'error', detail: e.message });
    }
  };
  await tryProbe('contacts.readonly', 'Contact search and import', () => client.searchContacts(conn.locationId!, 1));
  await tryProbe('opportunities.readonly', 'Pipelines and opportunities', () => client.listPipelines(conn.locationId!));
  await tryProbe('calendars.readonly', 'Calendars', () => client.listCalendars(conn.locationId!));
  await tryProbe('locations/customFields.readonly', 'Custom fields', () => client.listCustomFields(conn.locationId!));
  await tryProbe('conversations/message.readonly', 'Call activity sync', () => client.exportCallMessages(conn.locationId!, { limit: 10 }));
  if (location.companyId) await tryProbe('users.readonly', 'User mapping', () => client.searchUsers(location!.companyId!, conn.locationId!));
  else probes.push({ scope: 'users.readonly', feature: 'User mapping', status: 'not_tested', detail: 'Location did not report a company ID' });
  await tryProbe('payments/transactions.readonly', 'Payment verification', () => client.listTransactions(conn.locationId!, { limit: 1 }));
  for (const [scope, feature] of [['contacts.write', 'Create/update contacts'], ['opportunities.write', 'Create/update opportunities']] as const) {
    probes.push({ scope, feature, status: 'not_tested', detail: 'Write access is confirmed on the first approved write' });
  }

  const required = ['contacts.readonly', 'opportunities.readonly'];
  const missing = probes.filter((p) => p.status === 'missing');
  status = missing.some((p) => required.includes(p.scope)) ? 'permission_missing' : 'connected';
  message = missing.length ? `Connected to ${location.name}. Missing scopes: ${missing.map((p) => p.scope).join(', ')}` : `Connected to ${location.name}`;
  await record(db, conn.id, status, message, probes, location);
  return { status, message, probes, location: { name: location.name, timezone: location.timezone } };
}

async function record(db: Tx, id: string, status: string, message: string, probes: Probe[], location: { name: string; timezone?: string; companyId?: string } | null) {
  const now = new Date();
  await db.integrationConnection.update({
    where: { id },
    data: {
      status,
      statusDetail: { message, probes, testedAt: now.toISOString() },
      lastTestedAt: now,
      ...(status === 'connected' || status === 'permission_missing' ? { lastSuccessAt: now } : {}),
      ...(location ? { locationName: location.name, locationTimezone: location.timezone ?? null, companyId: location.companyId ?? null } : {}),
    },
  });
}

/** Reverse lookup of the configured stage mapping (GHL stage ID → internal stage key). */
export function internalStageFor(settings: SyncSettings, ghlStageId: string): PipelineStageKey | null {
  const hit = Object.entries(settings.stageMapping).find(([, remote]) => remote === ghlStageId);
  return hit && (PIPELINE_STAGE.values as readonly string[]).includes(hit[0]) ? (hit[0] as PipelineStageKey) : null;
}

/** Reverse lookup of the configured user mapping (GHL user ID → internal CRM user ID). */
export function crmUserFor(settings: SyncSettings, ghlUserId: string | null | undefined): string | null {
  if (!ghlUserId) return null;
  const hit = Object.entries(settings.userMapping).find(([, remote]) => remote === ghlUserId);
  return hit?.[0] ?? null;
}

export async function upsertMapping(db: Tx, conn: { id: string; workspaceId: string }, entityType: string, localId: string, remoteId: string, payloadHash?: string) {
  return db.integrationMapping.upsert({
    where: { connectionId_entityType_localId: { connectionId: conn.id, entityType, localId } },
    create: { workspaceId: conn.workspaceId, connectionId: conn.id, entityType, localId, remoteId, payloadHash },
    update: { remoteId, payloadHash, lastSyncedAt: new Date() },
  });
}
