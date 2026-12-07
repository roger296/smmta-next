/**
 * The eBay block on an order page: eBay order number, dispatch-by date, buyer
 * username, and (from later sections) tracking and cancellation.
 */
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useEbayOrderBlock, type EbayOrderBlock } from './api';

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

export function EbayOrderCard({ orderId, sourceChannel }: { orderId: string; sourceChannel: string | null | undefined }) {
  const isEbay = sourceChannel === 'EBAY';
  const block = useEbayOrderBlock(orderId, isEbay);
  if (!isEbay || !block.data) return null;
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">eBay</CardTitle>
      </CardHeader>
      <CardContent>
        <EbayOrderBlockView data={block.data} />
      </CardContent>
    </Card>
  );
}
