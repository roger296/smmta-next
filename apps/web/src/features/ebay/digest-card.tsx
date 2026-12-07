/**
 * The eBay block of the daily digest page: the last 24 hours of orders and
 * listings, errors, last night's check, and anything waiting for a person.
 */
import { Link } from '@tanstack/react-router';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { EbayDigestBlock } from '@/features/digest/use-digest';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function EbayDigestCard({ block }: { block: EbayDigestBlock | undefined }) {
  if (!block) return null;
  const quiet = block.ordersImported === 0 && block.listingsAdded === 0 && block.listingsEnded === 0;
  const problems = block.callErrors + block.orderErrors;
  return (
    <Card data-testid="ebay-digest">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">
          eBay {problems > 0 || block.waiting.length > 0 ? <Badge variant="destructive">needs you</Badge> : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-1 text-sm">
        {!block.connected ? <p>eBay is not connected.</p> : null}
        <p>{quiet ? 'No eBay orders or listing changes in the last 24 hours.' : `${plural(block.ordersImported, 'order')} imported; ${plural(block.listingsAdded, 'listing')} added, ${block.listingsEnded} ended.`}</p>
        {problems > 0 ? (
          <p>
            {plural(block.callErrors, 'failed call')}, {plural(block.orderErrors, 'order')} not imported.{' '}
            <Link to="/integrations/ebay/activity" className="underline">
              Activity
            </Link>
          </p>
        ) : null}
        {block.drift.map((d) => (
          <p key={d.channel}>
            Last night’s check ({d.channel}): {d.differences === 0 ? 'no differences.' : `${plural(d.differences, 'difference')}, ${d.corrected} corrected.`}
          </p>
        ))}
        {block.waiting.length > 0 ? (
          <div>
            <p className="font-medium">Waiting for you</p>
            <ul className="list-disc pl-5">
              {block.waiting.map((w) => (
                <li key={w.title}>
                  {w.title}
                  {w.count > 1 ? ` (${w.count})` : ''}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p>Nothing waiting for you on eBay.</p>
        )}
      </CardContent>
    </Card>
  );
}
