/**
 * The eBay block on an order page: eBay order number, dispatch-by date, buyer
 * username, tracking per parcel with Send again, and (section 9) cancellation.
 */
import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import { useCancelOnEbay, useEbayOrderBlock, useSendTracking, type EbayCancelReason, type EbayOrderBlock, type EbayParcelStatus } from './api';

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : '—');

export function EbayOrderBlockView({ data, now = new Date() }: { data: EbayOrderBlock; now?: Date }) {
  const late = !!data.shipBy && !data.fulfilmentPushedAt && new Date(data.shipBy).getTime() - now.getTime() < 86_400_000;
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
      <dt className="text-[var(--color-muted-foreground)]">eBay order</dt>
      <dd>{data.ebayOrderId}</dd>
      <dt className="text-[var(--color-muted-foreground)]">Dispatch by</dt>
      <dd>
        {day(data.shipBy)} {late ? <Badge variant="destructive">Due within a day</Badge> : null}
      </dd>
      <dt className="text-[var(--color-muted-foreground)]">eBay buyer</dt>
      <dd>{data.buyerUsername ?? '—'}</dd>
      <dt className="text-[var(--color-muted-foreground)]">Tracking on eBay</dt>
      <dd>{data.fulfilmentPushedAt ? `Sent ${day(data.fulfilmentPushedAt)}` : 'Not yet'}</dd>
      {data.overseas ? (
        <>
          <dt className="text-[var(--color-muted-foreground)]">Delivery</dt>
          <dd>Abroad (see the notes)</dd>
        </>
      ) : null}
      {data.cancelState && data.cancelState !== 'NONE_REQUESTED' ? (
        <>
          <dt className="text-[var(--color-muted-foreground)]">Cancellation</dt>
          <dd>{data.cancelState === 'CANCELED' ? 'Cancelled on eBay' : 'Requested on eBay'}</dd>
        </>
      ) : null}
    </dl>
  );
}

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export function parcelState(p: EbayParcelStatus): { text: string; bad: boolean } {
  switch (p.status) {
    case 'succeeded':
      return { text: p.sentAt ? `On eBay since ${when(p.sentAt)}` : 'On eBay', bad: false };
    case 'not_shipped':
      return { text: 'Not shipped yet', bad: false };
    case 'no_tracking':
      return { text: 'No tracking number, so not sent', bad: true };
    case 'dry_run':
      return { text: 'Not sent (dry run)', bad: false };
    case 'ambiguous':
      return { text: 'Unclear whether eBay got it; Send again checks eBay first', bad: true };
    case 'failed':
      return { text: `eBay refused it: ${p.error ?? 'unknown reason'}`, bad: true };
    case 'in_progress':
      return { text: 'Sending…', bad: false };
    default:
      return { text: 'Not sent yet', bad: true };
  }
}

export function ParcelList({ parcels, onSend, sending }: { parcels: EbayParcelStatus[]; onSend?: () => void; sending?: boolean }) {
  if (parcels.length === 0) return null;
  const canSend = parcels.some((p) => p.shipped && p.status !== 'succeeded');
  return (
    <div className="mt-3 space-y-1 text-sm">
      <p className="font-medium">Tracking on eBay</p>
      <ul className="space-y-1">
        {parcels.map((p) => {
          const st = parcelState(p);
          return (
            <li key={p.key} data-testid={`parcel-${p.key}`}>
              {p.source === 'warehouse' ? 'Warehouse parcel' : 'Supplier parcel'} ({p.lineCount} {p.lineCount === 1 ? 'line' : 'lines'})
              {p.courierName ? ` · ${p.courierName}` : ''}
              {p.trackingNumber ? ` ${p.trackingNumber}` : ''} ·{' '}
              <span className={st.bad ? 'text-[var(--color-destructive)]' : undefined}>{st.text}</span>
            </li>
          );
        })}
      </ul>
      {canSend && onSend ? (
        <Button size="sm" variant="outline" onClick={onSend} disabled={sending}>
          Send again
        </Button>
      ) : null}
    </div>
  );
}

const CANCEL_REASONS: Array<{ value: EbayCancelReason; label: string }> = [
  { value: 'OUT_OF_STOCK', label: 'Out of stock (counts against your seller rating)' },
  { value: 'BUYER_REQUESTED', label: 'The buyer asked to cancel' },
  { value: 'SHIPPING_ADDRESS_ISSUES', label: 'Problem with the delivery address' },
  { value: 'UNPAID_CONTRACT', label: 'The buyer has not paid' },
];

export function CancelOnEbay({ onCancel, busy }: { onCancel: (reason: EbayCancelReason) => void; busy?: boolean }) {
  const [open, setOpen] = React.useState(false);
  const [reason, setReason] = React.useState<EbayCancelReason>('BUYER_REQUESTED');
  if (!open) {
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Cancel on eBay
      </Button>
    );
  }
  return (
    <div role="group" aria-label="Cancel on eBay" className="space-y-2 rounded-md border border-[var(--color-border)] p-3 text-sm">
      <p className="text-[var(--color-destructive)]">
        This cancels the order on eBay and here, and refunds the buyer. A cancellation because something is out of stock counts against your seller rating, which affects where your listings appear.
      </p>
      <label className="flex items-center gap-2">
        Reason
        <select aria-label="Reason" className="rounded-md border border-[var(--color-border)] px-2 py-1" value={reason} onChange={(e) => setReason(e.target.value as EbayCancelReason)}>
          {CANCEL_REASONS.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
      </label>
      <div className="flex gap-2">
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => onCancel(reason)}>
          Cancel the order on eBay
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Keep the order
        </Button>
      </div>
    </div>
  );
}

export function EbayOrderCard({ orderId, sourceChannel }: { orderId: string; sourceChannel: string | null | undefined }) {
  const isEbay = sourceChannel === 'EBAY';
  const block = useEbayOrderBlock(orderId, isEbay);
  const send = useSendTracking(orderId);
  const cancel = useCancelOnEbay(orderId);
  const { toast } = useToast();
  if (!isEbay || !block.data) return null;
  const onSend = () =>
    send.mutate(undefined, {
      onSuccess: (r) =>
        toast(
          r.status === 'refused'
            ? { title: 'Not sent', description: r.reason, variant: 'destructive' }
            : { title: r.allSent ? 'Tracking is on eBay' : 'Sent what could be sent', description: r.allSent ? undefined : 'See each parcel below.' },
        ),
      onError: (e) => toast({ title: 'Tracking not sent', description: e.message, variant: 'destructive' }),
    });
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">eBay</CardTitle>
      </CardHeader>
      <CardContent>
        <EbayOrderBlockView data={block.data} />
        <ParcelList parcels={block.data.parcels ?? []} onSend={onSend} sending={send.isPending} />
        {block.data.cancelState !== 'CANCELED' && !(block.data.parcels ?? []).some((p) => p.shipped) ? (
          <div className="mt-3">
            <CancelOnEbay
              busy={cancel.isPending}
              onCancel={(reason) =>
                cancel.mutate(reason, {
                  onSuccess: (r) =>
                    toast(r.status === 'cancelled' ? { title: 'Cancelled on eBay' } : { title: 'Not cancelled: the order is on hold', description: r.reason, variant: 'destructive' }),
                  onError: (e) => toast({ title: 'Not cancelled', description: e.message, variant: 'destructive' }),
                })
              }
            />
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
