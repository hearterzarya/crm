import type { Permission } from '@everthere/shared';
import { useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  Bolt,
  CalendarDays,
  CheckSquare,
  ClipboardList,
  CreditCard,
  FileBarChart,
  Filter,
  Gauge,
  KanbanSquare,
  LifeBuoy,
  LogOut,
  Megaphone,
  Menu,
  Moon,
  Phone,
  PlugZap,
  RefreshCcw,
  ScrollText,
  Search,
  Settings,
  Sun,
  Upload,
  UserSearch,
  Users,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { api, qs, useApiQuery } from '../lib/api';
import { useMe } from '../lib/session';
import { cx, IconButton } from './ui';

type NavItem = { to: string; label: string; icon: LucideIcon; any: Permission[] };
export const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: 'Overview',
    items: [{ to: '/', label: 'Overview Dashboard', icon: Gauge, any: ['dashboard.view'] }],
  },
  {
    group: 'Customers',
    items: [
      { to: '/discovery', label: 'Customer Discovery', icon: UserSearch, any: ['discovery.view'] },
      { to: '/leads', label: 'All Leads', icon: ClipboardList, any: ['leads.view_all', 'leads.view_assigned'] },
      { to: '/customers', label: 'Customers', icon: UsersRound, any: ['customers.view'] },
      { to: '/pipeline', label: 'Sales Pipeline', icon: KanbanSquare, any: ['pipeline.view'] },
    ],
  },
  {
    group: 'Work',
    items: [
      { to: '/calls', label: 'Calling Activity', icon: Phone, any: ['calls.view'] },
      { to: '/appointments', label: 'Appointments', icon: CalendarDays, any: ['appointments.view'] },
      { to: '/tasks', label: 'Tasks', icon: CheckSquare, any: ['tasks.view'] },
      { to: '/tickets', label: 'Support Tickets', icon: LifeBuoy, any: ['tickets.view'] },
    ],
  },
  {
    group: 'Growth & revenue',
    items: [
      { to: '/campaigns', label: 'Campaigns & Sources', icon: Megaphone, any: ['campaigns.view'] },
      { to: '/automation', label: 'Automation', icon: Bolt, any: ['workflows.view'] },
      { to: '/payments', label: 'Payments', icon: CreditCard, any: ['payments.view'] },
      { to: '/memberships', label: 'Memberships', icon: RefreshCcw, any: ['memberships.view'] },
      { to: '/reports', label: 'Reports & Analytics', icon: FileBarChart, any: ['reports.view'] },
    ],
  },
  {
    group: 'Data Intelligence',
    items: [{ to: '/refinery', label: 'Smart Lead Refinery', icon: Filter, any: ['refinery.view'] }],
  },
  {
    group: 'Administration',
    items: [
      { to: '/data', label: 'Import & Export', icon: Upload, any: ['data.import', 'data.export'] },
      { to: '/team', label: 'Team Management', icon: Users, any: ['users.manage'] },
      { to: '/integrations', label: 'GoHighLevel Integration', icon: PlugZap, any: ['integrations.view'] },
      { to: '/notifications', label: 'Notifications', icon: Bell, any: [] },
      { to: '/audit', label: 'Audit Logs', icon: ScrollText, any: ['audit.view'] },
      { to: '/settings', label: 'System Settings', icon: Settings, any: [] },
    ],
  },
];

export function useNavItems() {
  const me = useMe();
  return useMemo(
    () => NAV.map((g) => ({ ...g, items: g.items.filter((i) => i.any.length === 0 || i.any.some((p) => me.permissions.includes(p))) })).filter((g) => g.items.length),
    [me.permissions],
  );
}

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const me = useMe();
  const groups = useNavItems();
  return (
    <nav aria-label="Main" className="flex h-full flex-col">
      <div className="flex h-12 items-center gap-2 border-b border-line px-4">
        <span aria-hidden className="grid size-6 place-items-center rounded bg-primary text-2xs font-bold text-on-primary">
          eT
        </span>
        <span className="truncate text-sm font-semibold">{me.workspace.businessName}</span>
      </div>
      <div className="flex-1 overflow-y-auto px-2 py-3">
        {groups.map((g) => (
          <div key={g.group} className="mb-3">
            <p className="px-2 pb-1 text-2xs font-medium tracking-wide text-muted uppercase">{g.group}</p>
            <ul>
              {g.items.map((i) => (
                <li key={i.to}>
                  <NavLink
                    to={i.to}
                    end={i.to === '/'}
                    onClick={onNavigate}
                    className={({ isActive }) => cx('flex h-8 items-center gap-2.5 rounded px-2 text-sm', isActive ? 'bg-primary-soft font-medium text-primary' : 'text-text hover:bg-subtle')}
                  >
                    <i.icon className="size-4 shrink-0" aria-hidden />
                    <span className="truncate">{i.label}</span>
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </nav>
  );
}

function useTheme() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  const toggle = () => {
    const next = !dark;
    document.documentElement.classList.toggle('dark', next);
    localStorage.setItem('theme', next ? 'dark' : 'light');
    setDark(next);
  };
  return { dark, toggle };
}

type SearchResult = { customers: { id: string; name: string; state: string | null }[]; tickets: { id: string; number: number; issueSummary: string }[] };

/** ⌘K / Ctrl+K: jump to a page, customer or ticket. */
function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const navigate = useNavigate();
  const groups = useNavItems();
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [active, setActive] = useState(0);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    const d = ref.current!;
    if (open && !d.open) {
      setQ('');
      d.showModal();
    }
    if (!open && d.open) d.close();
  }, [open]);
  const search = useApiQuery<SearchResult>(debounced.length >= 2 ? `/search${qs({ q: debounced })}` : null);
  const pages = groups.flatMap((g) => g.items).filter((i) => !q || i.label.toLowerCase().includes(q.toLowerCase()));
  const results = [
    ...(search.data?.customers.map((c) => ({ key: `c${c.id}`, label: c.name, hint: c.state ?? 'Customer', to: `/customers/${c.id}` })) ?? []),
    ...(search.data?.tickets.map((t) => ({ key: `t${t.id}`, label: `#${t.number} ${t.issueSummary}`, hint: 'Ticket', to: `/tickets?open=${t.id}` })) ?? []),
    ...pages.map((p) => ({ key: p.to, label: p.label, hint: 'Page', to: p.to })),
  ];
  const go = (to: string) => {
    onClose();
    navigate(to);
  };
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the click closes on a backdrop click; Escape already closes the native dialog.
    <dialog
      ref={ref}
      aria-label="Search"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => e.target === ref.current && onClose()}
      className="mx-auto mt-[12vh] w-[calc(100%-2rem)] max-w-xl rounded-md border border-line bg-elevated p-0 text-text shadow-2xl"
    >
      <div className="flex items-center gap-2 border-b border-line px-3">
        <Search className="size-4 text-muted" aria-hidden />
        <input
          autoFocus
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, results.length - 1));
            else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
            else if (e.key === 'Enter' && results[active]) go(results[active].to);
            else return;
            e.preventDefault();
          }}
          placeholder="Search customers by name, phone or email, tickets, or pages"
          role="combobox"
          aria-label="Search"
          aria-expanded={results.length > 0}
          aria-autocomplete="list"
          aria-controls="palette-results"
          aria-activedescendant={results[active] ? `pr-${results[active].key}` : undefined}
          className="h-11 flex-1 bg-transparent text-sm outline-none"
        />
      </div>
      {/* Combobox pattern: focus stays in the input, which moves `aria-activedescendant` over these options. */}
      <div id="palette-results" role="listbox" aria-label="Results" className="max-h-80 overflow-y-auto p-1">
        {results.map((r, i) => (
          // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard selection is handled by the combobox input (arrows and Enter).
          // biome-ignore lint/a11y/useFocusableInteractive: options in an aria-activedescendant listbox are not focusable by design.
          <div
            key={r.key}
            id={`pr-${r.key}`}
            role="option"
            aria-selected={i === active}
            onMouseEnter={() => setActive(i)}
            onClick={() => go(r.to)}
            className={cx('flex cursor-pointer items-center justify-between rounded px-2 py-1.5 text-sm', i === active && 'bg-subtle')}
          >
            <span className="truncate">{r.label}</span>
            <span className="text-xs text-muted">{r.hint}</span>
          </div>
        ))}
        {results.length === 0 && <p className="px-2 py-6 text-center text-sm text-muted">{search.isFetching ? 'Searching…' : 'Nothing found'}</p>}
      </div>
    </dialog>
  );
}

export function AppLayout() {
  const me = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const theme = useTheme();
  const [mobileNav, setMobileNav] = useState(false);
  const [palette, setPalette] = useState(false);
  const unread = useApiQuery<{ unread: number }>('/notifications', { refetchInterval: 60_000 }).data?.unread ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes the mobile menu whenever the route changes.
  useEffect(() => setMobileNav(false), [location.pathname]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const logout = async () => {
    await api.post('/auth/logout');
    qc.clear();
    navigate('/login');
  };

  return (
    <div className="flex min-h-dvh">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-elevated focus:px-3 focus:py-2">
        Skip to content
      </a>
      <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 border-r border-line bg-surface lg:block">
        <Sidebar />
      </aside>
      {mobileNav && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <button type="button" aria-label="Close menu" className="absolute inset-0 bg-black/40" onClick={() => setMobileNav(false)} />
          <aside className="absolute inset-y-0 left-0 w-64 border-r border-line bg-surface">
            <Sidebar onNavigate={() => setMobileNav(false)} />
          </aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {me.environment !== 'production' && (
          <div className="border-b border-warning/40 bg-warning-soft px-4 py-1 text-center text-xs text-warning-fg">
            {me.environment === 'staging' ? 'Staging environment' : 'Development environment'}
            {me.demoData && ' · Contains synthetic demo data (names start with "Demo"). Nothing here is a real customer or payment.'}
          </div>
        )}
        {me.environment === 'production' && me.demoData && (
          <div role="alert" className="border-b border-error/40 bg-error-soft px-4 py-1 text-center text-xs text-error-fg">
            This workspace is flagged as containing synthetic demo data.
          </div>
        )}
        <header className="sticky top-0 z-30 flex h-12 items-center gap-2 border-b border-line bg-surface px-3">
          <IconButton label="Open menu" className="lg:hidden" onClick={() => setMobileNav(true)}>
            <Menu className="size-4" />
          </IconButton>
          <button type="button" onClick={() => setPalette(true)} className="flex h-8 w-full max-w-md items-center gap-2 rounded border border-line bg-bg px-2.5 text-sm text-muted hover:border-line-strong">
            <Search className="size-4" aria-hidden />
            <span className="flex-1 truncate text-left">Search customers, tickets, pages</span>
            <kbd className="hidden rounded border border-line px-1 text-2xs sm:inline">Ctrl K</kbd>
          </button>
          <div className="ml-auto flex items-center gap-1">
            <IconButton label={theme.dark ? 'Use light theme' : 'Use dark theme'} onClick={theme.toggle}>
              {theme.dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </IconButton>
            <IconButton label={unread ? `Notifications, ${unread} unread` : 'Notifications'} className="relative" onClick={() => navigate('/notifications')}>
              <Bell className="size-4" />
              {unread > 0 && <span className="absolute top-1 right-1 grid min-w-3.5 place-items-center rounded-full bg-error px-0.5 text-[9px] leading-3.5 font-semibold text-white num">{unread > 99 ? '99+' : unread}</span>}
            </IconButton>
            <div className="ml-1 hidden text-right leading-tight sm:block">
              <p className="text-xs font-medium">{me.name}</p>
              <p className="text-2xs text-muted">{me.roles.map((r) => r.replace('_', ' ')).join(', ')}</p>
            </div>
            <IconButton label="Sign out" onClick={logout}>
              <LogOut className="size-4" />
            </IconButton>
          </div>
        </header>
        <main id="main" className="mx-auto w-full max-w-[1600px] flex-1 p-4 lg:p-6">
          <Outlet />
        </main>
      </div>
      <CommandPalette open={palette} onClose={() => setPalette(false)} />
    </div>
  );
}
