import type { Permission } from '@everthere/shared';
import { createContext, useContext, type ReactNode } from 'react';

export type Me = {
  id: string;
  name: string;
  email: string;
  roles: string[];
  permissions: Permission[];
  mfa: { enabled: boolean; verified: boolean; required: boolean };
  workspace: { id: string; businessName: string; timezone: string };
  environment: 'development' | 'test' | 'staging' | 'production';
  demoData: boolean;
};

const SessionContext = createContext<Me | null>(null);

export const SessionProvider = ({ me, children }: { me: Me; children: ReactNode }) => <SessionContext value={me}>{children}</SessionContext>;

export function useMe(): Me {
  const me = useContext(SessionContext);
  if (!me) throw new Error('useMe outside SessionProvider');
  return me;
}

/** True when the user holds any of the permissions. The server enforces the same rule; this only hides controls. */
export function useCan(...perms: Permission[]) {
  const me = useMe();
  return perms.some((p) => me.permissions.includes(p));
}

export const Can = ({ any, children }: { any: Permission[]; children: ReactNode }) => (useCan(...any) ? children : null);
