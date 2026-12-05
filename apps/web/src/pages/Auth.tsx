import { useQueryClient } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { Button, Field, FormError, Input } from '../components/ui';
import { api, ApiError, useApiMutation } from '../lib/api';
import type { Me } from '../lib/session';

const Shell = ({ title, children }: { title: string; children: ReactNode }) => (
  <main className="grid min-h-dvh place-items-center bg-bg p-4">
    <div className="w-full max-w-sm">
      <div className="mb-6 flex items-center gap-2">
        <span aria-hidden className="grid size-7 place-items-center rounded bg-primary text-xs font-bold text-on-primary">
          eT
        </span>
        <span className="font-semibold">everThere CRM</span>
      </div>
      <div className="rounded-md border border-line bg-surface p-5">
        <h1 className="mb-4 text-lg">{title}</h1>
        {children}
      </div>
    </div>
  </main>
);

export function LoginPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [needCode, setNeedCode] = useState(false);
  const login = useApiMutation(() => api.post('/auth/login', { email, password, ...(needCode ? { totp } : {}) }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate(undefined, {
      onSuccess: async () => {
        await qc.invalidateQueries();
        navigate('/', { replace: true });
      },
      onError: (err) => err.code === 'mfa_required' && setNeedCode(true),
    });
  };
  const showError = login.error && !(login.error.code === 'mfa_required' && !totp);
  return (
    <Shell title="Sign in">
      <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
        <Field label="Email" required>
          <Input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        </Field>
        <Field label="Password" required>
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </Field>
        {needCode && (
          <Field label="Authentication code" hint="The 6-digit code from your authenticator app.">
            <Input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={totp} onChange={(e) => setTotp(e.target.value.replace(/\D/g, ''))} autoFocus />
          </Field>
        )}
        {showError && <FormError error={login.error} />}
        <Button type="submit" variant="primary" loading={login.isPending} className="mt-1">
          {needCode ? 'Verify and sign in' : 'Sign in'}
        </Button>
      </form>
    </Shell>
  );
}

/** Privileged accounts must enroll an authenticator before reaching business data. */
export function MfaEnrollPage({ me }: { me: Me }) {
  const qc = useQueryClient();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const start = useApiMutation(() => api.post<{ secret: string; uri: string }>('/auth/mfa/setup'));
  const finish = useApiMutation(() => api.post(me.mfa.enabled ? '/auth/mfa/verify' : '/auth/mfa/enable', { code }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    finish.mutate(undefined, { onSuccess: () => qc.invalidateQueries() });
  };
  const signOut = async () => {
    await api.post('/auth/logout').catch((e: unknown) => {
      if (!(e instanceof ApiError)) throw e;
    });
    location.assign('/login');
  };
  return (
    <Shell title={me.mfa.enabled ? 'Verify your sign-in' : 'Set up two-factor authentication'}>
      {!me.mfa.enabled && !setup ? (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-muted">Your role can change settings and see sensitive data, so an authenticator app is required. You will need Google Authenticator, Microsoft Authenticator, 1Password or similar.</p>
          <FormError error={start.error} />
          <Button variant="primary" icon={<ShieldCheck className="size-4" />} loading={start.isPending} onClick={() => start.mutate(undefined, { onSuccess: setSetup })}>
            Start setup
          </Button>
        </div>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-3 text-sm">
          {setup && (
            <>
              <p className="text-muted">In your authenticator app, add an account using this setup key, then enter the code it shows.</p>
              <div className="rounded border border-line bg-subtle p-2 font-mono text-xs break-all select-all">{setup.secret.match(/.{1,4}/g)?.join(' ')}</div>
              <a className="text-xs text-primary underline" href={setup.uri}>
                Open in an authenticator app on this device
              </a>
            </>
          )}
          <Field label="6-digit code" required>
            <Input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus />
          </Field>
          <FormError error={finish.error} />
          <Button type="submit" variant="primary" loading={finish.isPending} disabled={code.length !== 6}>
            {me.mfa.enabled ? 'Verify' : 'Turn on two-factor authentication'}
          </Button>
        </form>
      )}
      <Button variant="ghost" size="sm" className="mt-3" onClick={signOut}>
        Sign out
      </Button>
    </Shell>
  );
}
