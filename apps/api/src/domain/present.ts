import { maskEmail, maskPhone } from '@everthere/shared';

/** Contact values are returned unmasked only to roles holding customers.view_pii. */
export function presentContact(m: { id: string; type: string; value: string; isPrimary: boolean; verifiedAt: Date | null }, pii: boolean) {
  return {
    id: m.id,
    type: m.type,
    value: pii ? m.value : m.type === 'phone' ? maskPhone(m.value) : maskEmail(m.value),
    masked: !pii,
    isPrimary: m.isPrimary,
    verified: !!m.verifiedAt,
  };
}

export const primaryOf = <T extends { type: string; isPrimary: boolean }>(methods: T[], type: 'phone' | 'email') =>
  methods.filter((m) => m.type === type).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))[0] ?? null;

export const fullName = (c: { firstName: string; lastName: string }) => `${c.firstName} ${c.lastName}`.trim();
