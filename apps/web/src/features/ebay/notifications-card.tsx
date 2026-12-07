/**
 * Notifications on the Connection screen: "Set up notifications" (the
 * destination and subscriptions, never automatic) and the latest inbox rows
 * with Replay.
 */
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import {
  NOTIFICATION_STATUS,
  useEbayNotifications,
  useEbayReplayNotification,
  useEbaySetupNotifications,
  type EbayNotificationRow,
} from './api';

export function NotificationList({ rows, onReplay, busy }: { rows: EbayNotificationRow[]; onReplay: (id: string) => void; busy?: boolean }) {
  if (rows.length === 0) return <p className="text-sm text-[var(--color-muted-foreground)]">No notifications received yet.</p>;
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-[var(--color-muted-foreground)]">
          <th className="py-1">Received</th>
          <th>Event</th>
          <th>Status</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className="border-t border-[var(--color-border)]">
            <td className="py-1">{new Date(r.receivedAt).toLocaleString('en-GB')}</td>
            <td>{r.topic}</td>
            <td>
              <Badge variant={r.status === 'failed' ? 'destructive' : r.status === 'processed' ? 'default' : 'outline'}>{NOTIFICATION_STATUS[r.status] ?? r.status}</Badge>
              {r.error ? <span className="ml-2 text-[var(--color-destructive)]">{r.error}</span> : null}
            </td>
            <td className="text-right">
              {r.status !== 'processed' && r.status !== 'ignored' ? (
                <Button size="sm" variant="outline" onClick={() => onReplay(r.id)} disabled={busy}>
                  Replay
                </Button>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function NotificationsCard({ channelId }: { channelId: string | null }) {
  const list = useEbayNotifications();
  const replay = useEbayReplayNotification();
  const setup = useEbaySetupNotifications();
  const { toast } = useToast();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Notifications from eBay</CardTitle>
        <CardDescription>eBay tells us about orders, cancellations and returns at once; the 5-minute order check catches anything missed.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {channelId ? (
          <Button
            variant="outline"
            disabled={setup.isPending}
            onClick={() =>
              setup.mutate(channelId, {
                onSuccess: (r) => toast({ title: 'Notifications set up', description: r.created.length ? `Subscribed to ${r.created.join(', ')}.` : 'Everything was already in place.' }),
                onError: (e) => toast({ title: 'Could not set up notifications', description: e.message, variant: 'destructive' }),
              })
            }
          >
            Set up notifications
          </Button>
        ) : null}
        <NotificationList
          rows={list.data ?? []}
          busy={replay.isPending}
          onReplay={(id) => replay.mutate({ id }, { onSuccess: (r) => toast({ title: `Replayed: ${NOTIFICATION_STATUS[r.outcome] ?? r.outcome}` }) })}
        />
      </CardContent>
    </Card>
  );
}
