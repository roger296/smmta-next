/**
 * Integrations → eBay → Activity (docs/ebay/SPEC.md § Admin UI): the alerts
 * waiting for a person, the sync log (every eBay call, its result and
 * retries) filtered by listing, order, operation and result, and the webhook
 * inbox with its replay action.
 */
import * as React from 'react';
import { Link } from '@tanstack/react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import { useActivityOperations, useEbayActivity, useEbayAlerts, useResolveAlert, type EbayActivityFilter, type EbayActivityRow, type EbayAlertRow } from './api';
import { NotificationsCard } from './notifications-card';

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

const STATUS_LABELS: Record<string, string> = {
  succeeded: 'Done',
  failed: 'Failed',
  ambiguous: 'Unknown outcome',
  in_progress: 'Running',
  dry_run: 'Dry run (not sent)',
};

const statusVariant = (s: string) => (s === 'failed' || s === 'ambiguous' ? 'destructive' : s === 'succeeded' ? 'default' : 'secondary');

export function AlertList({ alerts, onResolve, busy }: { alerts: EbayAlertRow[]; onResolve?: (id: string) => void; busy?: boolean }) {
  if (alerts.length === 0) return <p className="text-sm text-[var(--color-muted-foreground)]">Nothing is waiting for you.</p>;
  return (
    <ul className="space-y-2 text-sm">
      {alerts.map((a) => (
        <li key={a.id} data-testid={`alert-${a.id}`} className="flex items-start justify-between gap-3 border-t border-[var(--color-border)] pt-2">
          <div>
            <p className="font-medium">
              {a.severity === 'urgent' ? <Badge variant="destructive">Urgent</Badge> : null} {a.title}
              {a.count > 1 ? <span className="ml-1 text-xs text-[var(--color-muted-foreground)]">×{a.count}</span> : null}
            </p>
            <p>{a.message}</p>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              First {when(a.firstRaisedAt)} · last {when(a.lastRaisedAt)} · {a.sentAt ? `emailed ${when(a.sentAt)}` : 'not emailed yet'}
              {a.entityType === 'order' && a.entityId ? (
                <>
                  {' · '}
                  <Link to="/orders/$id" params={{ id: a.entityId }} className="underline">
                    Open the order
                  </Link>
                </>
              ) : null}
            </p>
          </div>
          {onResolve && !a.resolvedAt ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onResolve(a.id)}>
              Mark dealt with
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function ActivityFilters({ value, onChange, operations }: { value: EbayActivityFilter; onChange: (f: EbayActivityFilter) => void; operations: string[] }) {
  const set = (patch: Partial<EbayActivityFilter>) => onChange({ ...value, ...patch, page: 1 });
  return (
    <div className="flex flex-wrap items-end gap-2 text-sm">
      <label>
        Result
        <select aria-label="Result" className="block rounded-md border border-[var(--color-border)] px-2 py-2" value={value.status ?? ''} onChange={(e) => set({ status: e.target.value || undefined })}>
          <option value="">All</option>
          <option value="problems">Failures and unknown outcomes</option>
          <option value="failed">Failed</option>
          <option value="ambiguous">Unknown outcome</option>
          <option value="succeeded">Done</option>
          <option value="dry_run">Dry run</option>
        </select>
      </label>
      <label>
        Operation
        <select aria-label="Operation" className="block rounded-md border border-[var(--color-border)] px-2 py-2" value={value.operation ?? ''} onChange={(e) => set({ operation: e.target.value || undefined })}>
          <option value="">All</option>
          {operations.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      </label>
      <label>
        Listing id
        <Input aria-label="Listing id" className="w-72" value={value.listingId ?? ''} onChange={(e) => set({ listingId: e.target.value.trim() || undefined })} placeholder="From the Listings screen" />
      </label>
      <label>
        Order id
        <Input aria-label="Order id" className="w-72" value={value.orderId ?? ''} onChange={(e) => set({ orderId: e.target.value.trim() || undefined })} placeholder="From the order page address" />
      </label>
      <label>
        Search
        <Input aria-label="Search activity" className="w-56" value={value.q ?? ''} onChange={(e) => set({ q: e.target.value || undefined })} placeholder="Key, error text or id" />
      </label>
    </div>
  );
}

export function ActivityTable({ rows }: { rows: EbayActivityRow[] }) {
  const [open, setOpen] = React.useState<string | null>(null);
  if (rows.length === 0) return <p className="text-sm text-[var(--color-muted-foreground)]">No eBay calls match.</p>;
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-[var(--color-muted-foreground)]">
          <th className="py-1">When</th>
          <th>Operation</th>
          <th>About</th>
          <th>Result</th>
          <th>Tries</th>
          <th>Problem</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <React.Fragment key={r.id}>
            <tr className="cursor-pointer border-t border-[var(--color-border)]" onClick={() => setOpen(open === r.id ? null : r.id)}>
              <td className="py-1">{when(r.updatedAt)}</td>
              <td>{r.operation}</td>
              <td>
                {r.entityType === 'order' ? (
                  <Link to="/orders/$id" params={{ id: r.entityId }} className="underline" onClick={(e) => e.stopPropagation()}>
                    Order
                  </Link>
                ) : (
                  <span title={r.entityId}>{r.entityType.replace('_', ' ')}</span>
                )}
              </td>
              <td>
                <Badge variant={statusVariant(r.status)}>{STATUS_LABELS[r.status] ?? r.status}</Badge>
              </td>
              <td>{r.attempts}</td>
              <td className="text-[var(--color-destructive)]">
                {r.httpStatus ? `HTTP ${r.httpStatus} ` : ''}
                {r.error ?? ''}
              </td>
            </tr>
            {open === r.id ? (
              <tr>
                <td colSpan={6} className="bg-[var(--color-muted)] p-2">
                  <pre className="whitespace-pre-wrap text-xs">{JSON.stringify({ sent: r.request, received: r.response }, null, 2)}</pre>
                </td>
              </tr>
            ) : null}
          </React.Fragment>
        ))}
      </tbody>
    </table>
  );
}

export function ActivityPanel() {
  const [filter, setFilter] = React.useState<EbayActivityFilter>({ page: 1 });
  const activity = useEbayActivity(filter);
  const ops = useActivityOperations();
  const alerts = useEbayAlerts();
  const resolve = useResolveAlert();
  const { toast } = useToast();
  const page = filter.page ?? 1;
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Waiting for you</CardTitle>
          <CardDescription>Each alert is emailed once to the eBay alert address; the same problem again only raises its count.</CardDescription>
        </CardHeader>
        <CardContent>
          <AlertList
            alerts={alerts.data ?? []}
            busy={resolve.isPending}
            onResolve={(id) => resolve.mutate(id, { onSuccess: () => toast({ title: 'Marked dealt with' }), onError: (e) => toast({ title: 'Not changed', description: e.message, variant: 'destructive' }) })}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>eBay calls</CardTitle>
          <CardDescription>Every call to eBay, newest first. Click a row to see what was sent and received (buyer details and secrets are removed).</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <ActivityFilters value={filter} onChange={setFilter} operations={ops.data ?? []} />
          <ActivityTable rows={activity.data ?? []} />
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setFilter({ ...filter, page: page - 1 })}>
              Newer
            </Button>
            <Button size="sm" variant="outline" disabled={(activity.data?.length ?? 0) < 50} onClick={() => setFilter({ ...filter, page: page + 1 })}>
              Older
            </Button>
          </div>
        </CardContent>
      </Card>
      <NotificationsCard channelId={null} />
    </div>
  );
}
