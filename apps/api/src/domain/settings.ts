import { SERVICE_CATEGORY, businessSettingsInput, type BusinessSettings } from '@everthere/shared';
import type { Tx } from '../db.js';

/** Conservative defaults: calls only 9:00–20:00 customer-local, Mon–Sat. Admins can change these after legal review. */
export const DEFAULT_SETTINGS: BusinessSettings = {
  businessName: 'everThere',
  timezone: 'America/New_York',
  callingHours: { start: '09:00', end: '20:00', days: [1, 2, 3, 4, 5, 6] },
  offeredServices: [...SERVICE_CATEGORY.values],
  serviceStates: [],
  automationPaused: false,
  revenueRecognition: 'net_of_refunds',
};

export async function getBusinessSettings(db: Tx, workspaceId: string): Promise<BusinessSettings> {
  const row = await db.systemSetting.findUnique({ where: { workspaceId_key: { workspaceId, key: 'business' } } });
  const parsed = businessSettingsInput.safeParse(row?.value);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}
