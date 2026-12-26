import './styles.css';
import { QueryClientProvider } from '@tanstack/react-query';
import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, Outlet, RouterProvider, useRouteError } from 'react-router';
import { AppLayout } from './components/Layout';
import { ErrorState, Loading, ToastProvider } from './components/ui';
import { ApiError, queryClient, useApiQuery } from './lib/api';
import { SessionProvider, type Me } from './lib/session';
import { LoginPage, MfaEnrollPage } from './pages/Auth';

const page = (load: () => Promise<Record<string, React.ComponentType>>, name: string) => {
  const C = lazy(async () => ({ default: (await load())[name]! }));
  return (
    <Suspense fallback={<Loading rows={8} />}>
      <C />
    </Suspense>
  );
};

/** Loads the session; unauthenticated users go to sign-in, privileged users without MFA must enroll first. */
function Authenticated() {
  const me = useApiQuery<Me>('/auth/me');
  if (me.error instanceof ApiError && me.error.status === 401) return <Navigate to="/login" replace />;
  if (me.error) return <ErrorState error={me.error} retry={() => me.refetch()} />;
  if (!me.data) return <Loading rows={8} />;
  const { mfa } = me.data;
  if ((mfa.required && !mfa.enabled) || (mfa.enabled && !mfa.verified)) return <MfaEnrollPage me={me.data} />;
  return (
    <SessionProvider me={me.data}>
      <Outlet />
    </SessionProvider>
  );
}

function RouteError() {
  const err = useRouteError();
  return <ErrorState error={err} retry={() => location.reload()} />;
}

const router = createBrowserRouter([
  { path: '/login', element: <LoginPage /> },
  {
    element: <Authenticated />,
    errorElement: <RouteError />,
    children: [
      {
        element: <AppLayout />,
        errorElement: <RouteError />,
        children: [
          { index: true, element: page(() => import('./pages/Dashboard'), 'DashboardPage') },
          { path: 'discovery', element: page(() => import('./pages/Discovery'), 'DiscoveryPage') },
          { path: 'leads', element: page(() => import('./pages/Leads'), 'LeadsPage') },
          { path: 'customers', element: page(() => import('./pages/Customers'), 'CustomersPage') },
          { path: 'customers/:id', element: page(() => import('./pages/Customer360'), 'Customer360Page') },
          { path: 'pipeline', element: page(() => import('./pages/Pipeline'), 'PipelinePage') },
          { path: 'calls', element: page(() => import('./pages/Calls'), 'CallsPage') },
          { path: 'appointments', element: page(() => import('./pages/Appointments'), 'AppointmentsPage') },
          { path: 'tasks', element: page(() => import('./pages/Tasks'), 'TasksPage') },
          { path: 'tickets', element: page(() => import('./pages/Tickets'), 'TicketsPage') },
          { path: 'campaigns', element: page(() => import('./pages/Campaigns'), 'CampaignsPage') },
          { path: 'automation', element: page(() => import('./pages/Automation'), 'AutomationPage') },
          { path: 'payments', element: page(() => import('./pages/Payments'), 'PaymentsPage') },
          { path: 'memberships', element: page(() => import('./pages/Memberships'), 'MembershipsPage') },
          { path: 'reports', element: page(() => import('./pages/Reports'), 'ReportsPage') },
          { path: 'refinery', element: page(() => import('./pages/Refinery'), 'RefineryPage') },
          { path: 'refinery/:id', element: page(() => import('./pages/RefineryJob'), 'RefineryJobPage') },
          { path: 'data', element: page(() => import('./pages/ImportExport'), 'ImportExportPage') },
          { path: 'team', element: page(() => import('./pages/Team'), 'TeamPage') },
          { path: 'integrations', element: page(() => import('./pages/Integration'), 'IntegrationPage') },
          { path: 'notifications', element: page(() => import('./pages/Notifications'), 'NotificationsPage') },
          { path: 'audit', element: page(() => import('./pages/Audit'), 'AuditPage') },
          { path: 'settings', element: page(() => import('./pages/Settings'), 'SettingsPage') },
          { path: '*', element: <ErrorState error={new ApiError(404, 'not_found', 'This page does not exist.')} /> },
        ],
      },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
