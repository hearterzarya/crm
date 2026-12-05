import { Link } from 'react-router';
import { Async, Button, Dot, EmptyState, PageHeader, Panel, cx, useToast } from '../components/ui';
import { api, useApiMutation, useApiQuery } from '../lib/api';
import { fmtDateTime, fmtRelative } from '../lib/format';
import { useMe } from '../lib/session';

type Notification = { id: string; type: string; title: string; body: string; link: string | null; readAt: string | null; createdAt: string };

export function NotificationsPage() {
  const { workspace } = useMe();
  const toast = useToast();
  const q = useApiQuery<{ items: Notification[]; unread: number }>('/notifications', { refetchInterval: 60_000 });
  const read = useApiMutation((id: string) => api.post(`/notifications/${id}/read`), ['/notifications']);
  const readAll = useApiMutation(() => api.post('/notifications/read-all'), ['/notifications']);
  return (
    <>
      <PageHeader
        title="Notifications"
        description="Assignments, failed syncs and automation alerts for you. The 50 most recent are kept here."
        actions={
          <Button disabled={!q.data?.unread} loading={readAll.isPending} onClick={() => readAll.mutate(undefined, { onSuccess: () => toast('All marked as read') })}>
            Mark all as read
          </Button>
        }
      />
      <Panel bodyClass="p-0">
        <Async q={q}>
          {({ items }) =>
            items.length === 0 ? (
              <EmptyState title="You're all caught up" />
            ) : (
              <ul className="divide-y divide-line">
                {items.map((n) => {
                  const markRead = () => !n.readAt && read.mutate(n.id);
                  return (
                    <li key={n.id} className={cx('flex items-start gap-3 px-3 py-2.5', !n.readAt && 'bg-primary-soft/30')}>
                      <span className="mt-1.5">{n.readAt ? <span className="inline-block size-1.5" /> : <Dot tone="primary" />}</span>
                      <div className="min-w-0 flex-1">
                        {n.link ? (
                          <Link to={n.link} onClick={markRead} className={cx('text-sm hover:underline', !n.readAt && 'font-medium')}>
                            {n.title}
                          </Link>
                        ) : (
                          <p className={cx('text-sm', !n.readAt && 'font-medium')}>{n.title}</p>
                        )}
                        {n.body && <p className="text-sm text-muted">{n.body}</p>}
                        <p className="text-xs text-muted" title={fmtDateTime(n.createdAt, workspace.timezone)}>
                          {fmtRelative(n.createdAt)}
                          {!n.readAt && <span className="sr-only"> · unread</span>}
                        </p>
                      </div>
                      {!n.readAt && (
                        <Button size="sm" variant="ghost" onClick={markRead}>
                          Mark read
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )
          }
        </Async>
      </Panel>
    </>
  );
}
