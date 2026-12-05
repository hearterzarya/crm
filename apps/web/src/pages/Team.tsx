import type { Permission } from '@everthere/shared';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Async, Badge, Button, Checkbox, ConfirmDialog, Dialog, EmptyState, Field, FormError, Input, PageHeader, Panel, Select, StatusBadge, Tabs, useToast } from '../components/ui';
import { api, useApiMutation, useApiQuery } from '../lib/api';
import { fmtDateTime, fmtRelative } from '../lib/format';
import { useMe } from '../lib/session';

type User = { id: string; email: string; name: string; status: 'active' | 'disabled'; mfaEnabled: boolean; lastLoginAt: string | null; lockedUntil: string | null; createdAt: string; roles: { key: string; name: string }[] };
type Role = { id: string; key: string; name: string; privileged: boolean; isSystem: boolean; users: number; permissions: Permission[] };
type Roles = { roles: Role[]; catalog: Record<Permission, string> };

export function TeamPage() {
  const [tab, setTab] = useState<'users' | 'roles'>('users');
  return (
    <>
      <PageHeader title="Team management" description="Changing someone's roles or disabling them signs them out everywhere. Privileged roles must use two-factor authentication." />
      <Tabs tabs={[{ key: 'users', label: 'Team members' }, { key: 'roles', label: 'Roles and permissions' }]} value={tab} onChange={setTab} />
      <div className="mt-3">{tab === 'users' ? <Users /> : <RolesView />}</div>
    </>
  );
}

function Users() {
  const me = useMe();
  const toast = useToast();
  const q = useApiQuery<User[]>('/users');
  const roles = useApiQuery<Roles>('/roles').data?.roles ?? [];
  const [editing, setEditing] = useState<User | 'new' | null>(null);
  const [confirm, setConfirm] = useState<{ user: User; action: 'reset-mfa' | 'unlock' | 'disable' | 'enable' } | null>(null);
  const act = useApiMutation((c: { user: User; action: string }) =>
    c.action === 'disable' || c.action === 'enable' ? api.patch(`/users/${c.user.id}`, { status: c.action === 'disable' ? 'disabled' : 'active' }) : api.post(`/users/${c.user.id}/${c.action}`),
  ['/users']);
  const locked = (u: User) => u.lockedUntil && new Date(u.lockedUntil) > new Date();
  const COPY = {
    'reset-mfa': ['Reset two-factor authentication?', 'They will be signed out and must enrol a new authenticator at next sign-in.', 'Reset'],
    unlock: ['Unlock this account?', 'Clears failed sign-in attempts so they can try again now.', 'Unlock'],
    disable: ['Disable this account?', 'They are signed out immediately and cannot sign in. Their records and history are kept.', 'Disable'],
    enable: ['Re-enable this account?', 'They will be able to sign in again with their existing password.', 'Enable'],
  } as const;
  return (
    <Panel
      title="Team members"
      bodyClass="p-0"
      actions={
        <Button size="sm" variant="primary" icon={<Plus className="size-3.5" />} onClick={() => setEditing('new')}>
          Add member
        </Button>
      }
    >
      <Async q={q}>
        {(users) =>
          users.length === 0 ? (
            <EmptyState title="No team members" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line text-left text-xs text-muted">
                    <th scope="col" className="px-3 py-2 font-medium">Name</th>
                    <th scope="col" className="px-3 py-2 font-medium">Roles</th>
                    <th scope="col" className="px-3 py-2 font-medium">Two-factor</th>
                    <th scope="col" className="px-3 py-2 font-medium">Last sign-in</th>
                    <th scope="col" className="px-3 py-2 font-medium">Status</th>
                    <th scope="col" className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {users.map((u) => (
                    <tr key={u.id}>
                      <td className="px-3 py-2">
                        <p className="font-medium">
                          {u.name}
                          {u.id === me.id && <span className="font-normal text-muted"> (you)</span>}
                        </p>
                        <p className="text-xs text-muted">{u.email}</p>
                      </td>
                      <td className="px-3 py-2">
                        <span className="flex flex-wrap gap-1">
                          {u.roles.map((r) => (
                            <Badge key={r.key}>{r.name}</Badge>
                          ))}
                        </span>
                      </td>
                      <td className="px-3 py-2">{u.mfaEnabled ? <StatusBadge tone="success">On</StatusBadge> : <StatusBadge tone="warning">Not set up</StatusBadge>}</td>
                      <td className="px-3 py-2 text-muted" title={fmtDateTime(u.lastLoginAt, me.workspace.timezone)}>
                        {u.lastLoginAt ? fmtRelative(u.lastLoginAt) : 'Never'}
                      </td>
                      <td className="px-3 py-2">{locked(u) ? <StatusBadge tone="error">Locked</StatusBadge> : u.status === 'active' ? <StatusBadge tone="success">Active</StatusBadge> : <StatusBadge tone="neutral">Disabled</StatusBadge>}</td>
                      <td className="px-3 py-2">
                        <span className="flex justify-end gap-1">
                          <Button size="sm" variant="ghost" onClick={() => setEditing(u)}>
                            Edit
                          </Button>
                          {locked(u) && (
                            <Button size="sm" variant="ghost" onClick={() => setConfirm({ user: u, action: 'unlock' })}>
                              Unlock
                            </Button>
                          )}
                          {u.mfaEnabled && (
                            <Button size="sm" variant="ghost" onClick={() => setConfirm({ user: u, action: 'reset-mfa' })}>
                              Reset 2FA
                            </Button>
                          )}
                          {u.id !== me.id && (
                            <Button size="sm" variant="ghost" onClick={() => setConfirm({ user: u, action: u.status === 'active' ? 'disable' : 'enable' })}>
                              {u.status === 'active' ? 'Disable' : 'Enable'}
                            </Button>
                          )}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Async>
      {editing && <UserDialog user={editing === 'new' ? null : editing} roles={roles} onClose={() => setEditing(null)} />}
      {confirm && (
        <ConfirmDialog
          open
          onClose={() => setConfirm(null)}
          title={COPY[confirm.action][0]}
          body={
            <p>
              <span className="font-medium">{confirm.user.name}</span> — {COPY[confirm.action][1]}
            </p>
          }
          confirmLabel={COPY[confirm.action][2]}
          danger={confirm.action === 'disable'}
          loading={act.isPending}
          error={act.error}
          onConfirm={() => act.mutate(confirm, { onSuccess: () => {
              toast('Done');
              setConfirm(null);
            } })}
        />
      )}
    </Panel>
  );
}

function UserDialog({ user, roles, onClose }: { user: User | null; roles: Role[]; onClose: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(user?.name ?? '');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [roleKeys, setRoleKeys] = useState<string[]>(user?.roles.map((r) => r.key) ?? []);
  const save = useApiMutation(() => (user ? api.patch(`/users/${user.id}`, { name, roleKeys }) : api.post('/users', { name, email, password, roleKeys })), ['/users', '/roles', '/agents']);
  const err = save.error;
  return (
    <Dialog
      open
      onClose={onClose}
      title={user ? `Edit ${user.name}` : 'Add team member'}
      description={user ? 'Changing roles signs this person out so the new permissions apply immediately.' : 'Share the temporary password privately. They can change it after signing in.'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} disabled={!roleKeys.length} onClick={() => save.mutate(undefined, { onSuccess: () => {
                toast(user ? 'Member updated' : 'Member added');
                onClose();
              } })}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="Name" required error={err?.fieldError('name')}>
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        {!user && (
          <>
            <Field label="Email" required error={err?.fieldError('email')}>
              <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
            </Field>
            <Field label="Temporary password" required hint="At least 12 characters" error={err?.fieldError('password')}>
              <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
            </Field>
          </>
        )}
        <fieldset>
          <legend className="mb-1 text-xs font-medium">Roles</legend>
          <div className="flex flex-col gap-1">
            {roles.map((r) => (
              <Checkbox
                key={r.key}
                label={
                  <>
                    {r.name}
                    {r.privileged && <span className="text-xs text-muted"> · requires two-factor</span>}
                  </>
                }
                checked={roleKeys.includes(r.key)}
                onChange={(on) => setRoleKeys(on ? [...roleKeys, r.key] : roleKeys.filter((k) => k !== r.key))}
              />
            ))}
          </div>
        </fieldset>
        <FormError error={err && !err.details.fields ? err : null} />
      </div>
    </Dialog>
  );
}

function RolesView() {
  const toast = useToast();
  const q = useApiQuery<Roles>('/roles');
  const [roleId, setRoleId] = useState('');
  return (
    <Async q={q}>
      {({ roles, catalog }) => {
        const role = roles.find((r) => r.id === roleId) ?? roles[0];
        if (!role) return <EmptyState title="No roles" />;
        return (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <Select aria-label="Role" value={role.id} onChange={(e) => setRoleId(e.target.value)} options={roles.map((r) => ({ value: r.id, label: `${r.name} (${r.users})` }))} className="w-64" />
              {role.privileged && <Badge tone="warning">Privileged · two-factor required</Badge>}
            </div>
            <RoleEditor key={role.id} role={role} catalog={catalog} onSaved={() => toast('Permissions saved')} />
          </div>
        );
      }}
    </Async>
  );
}

function RoleEditor({ role, catalog, onSaved }: { role: Role; catalog: Record<Permission, string>; onSaved: () => void }) {
  const [perms, setPerms] = useState<Set<Permission>>(new Set(role.permissions));
  const save = useApiMutation(() => api.put(`/roles/${role.id}/permissions`, { permissions: [...perms] }), ['/roles']);
  const locked = role.key === 'owner';
  const groups = Object.entries(catalog).reduce<Record<string, [Permission, string][]>>((acc, [k, label]) => {
    const g = k.split('.')[0]!;
    const list = acc[g] ?? [];
    list.push([k as Permission, label]);
    acc[g] = list;
    return acc;
  }, {});
  const dirty = perms.size !== role.permissions.length || role.permissions.some((p) => !perms.has(p));
  return (
    <Panel
      title={`${role.name} permissions`}
      actions={
        !locked && (
          <Button size="sm" variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onSaved })}>
            Save permissions
          </Button>
        )
      }
    >
      {locked && <p className="mb-3 text-sm text-muted">The owner role always holds every permission.</p>}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {Object.entries(groups).map(([group, items]) => (
          <fieldset key={group}>
            <legend className="mb-1 text-xs font-semibold text-muted uppercase">{group}</legend>
            <div className="flex flex-col gap-1">
              {items.map(([k, label]) => (
                <Checkbox
                  key={k}
                  label={label}
                  disabled={locked}
                  checked={perms.has(k)}
                  onChange={(on) =>
                    setPerms((s) => {
                      const n = new Set(s);
                      if (on) n.add(k);
                      else n.delete(k);
                      return n;
                    })
                  }
                />
              ))}
            </div>
          </fieldset>
        ))}
      </div>
      <div className="mt-3">
        <FormError error={save.error} />
      </div>
    </Panel>
  );
}
