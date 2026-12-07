/**
 * Integrations → eBay → Order errors: eBay orders that could not be imported,
 * with the reason, the attempts, and Retry or Mark resolved.
 */
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import { useOrderErrors, useResolveOrderError, useRetryOrderError, type EbayOrderError } from './api';

export function OrderErrorsTable({ rows, onRetry, onResolve, busy }: { rows: EbayOrderError[]; onRetry: (id: string) => void; onResolve: (id: string) => void; busy?: boolean }) {
  if (rows.length === 0) return <p className="text-sm text-[var(--color-muted-foreground)]">Every eBay order has been imported.</p>;
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-[var(--color-muted-foreground)]">
          <th className="py-1">eBay order</th>
          <th>Why it was not imported</th>
          <th>Attempts</th>
          <th>Last tried</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className="border-t border-[var(--color-border)]">
            <td className="py-1">{r.ebayOrderId}</td>
            <td className="text-[var(--color-destructive)]">{r.reason}</td>
            <td>{r.attempts}</td>
            <td>{new Date(r.lastAttemptAt).toLocaleString('en-GB')}</td>
            <td className="space-x-1 text-right">
              <Button size="sm" disabled={busy} onClick={() => onRetry(r.id)}>
                Retry
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onResolve(r.id)}>
                Mark resolved
              </Button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function OrderErrorsPanel() {
  const errors = useOrderErrors();
  const retry = useRetryOrderError();
  const resolve = useResolveOrderError();
  const { toast } = useToast();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Order errors</CardTitle>
        <CardDescription>Nothing is dropped: each order waits here until it imports or you mark it resolved. Fix the cause (usually a SKU that is not on an eBay listing here) and press Retry.</CardDescription>
      </CardHeader>
      <CardContent>
        <OrderErrorsTable
          rows={errors.data ?? []}
          busy={retry.isPending || resolve.isPending}
          onRetry={(id) =>
            retry.mutate(id, {
              onSuccess: (r) => toast({ title: r.status === 'imported' ? `Imported as ${r.orderNumber}` : r.status === 'failed' ? `Still failing: ${r.reason}` : `Done: ${r.status}` }),
            })
          }
          onResolve={(id) => resolve.mutate(id)}
        />
      </CardContent>
    </Card>
  );
}
