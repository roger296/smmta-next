/**
 * The eBay panel on a product page: listing mode, quantity cap, status, and
 * List now / End listing.
 */
import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import { describeSync, useProductPanel, useProductPanelActions, useSyncListing, type ProductPanel } from './api';
import { useEbayChannel } from './channel-picker';

export function ProductPanelView({
  data,
  onSave,
  onListNow,
  onEnd,
  onSync,
  busy,
}: {
  data: ProductPanel;
  onSave: (v: { listingMode: 'auto' | 'always' | 'never' | null; quantityCap: number | null }) => void;
  onListNow: () => void;
  onEnd: () => void;
  onSync?: () => void;
  busy?: boolean;
}) {
  const [mode, setMode] = React.useState<'auto' | 'always' | 'never'>(data.listingMode ?? 'auto');
  const [cap, setCap] = React.useState(data.quantityCap === null ? '' : String(data.quantityCap));
  const l = data.listing;
  const live = l && (l.status === 'active' || l.status === 'out_of_stock');
  return (
    <div className="space-y-4 text-sm">
      <div>
        Status: {l ? <Badge>{l.statusLabel}</Badge> : <Badge variant="outline">Not on eBay</Badge>}
        {l?.ebayUrl ? (
          <a href={l.ebayUrl} target="_blank" rel="noreferrer" className="ml-2 underline">
            Open on eBay
          </a>
        ) : null}
        {l?.quantity !== null && l?.quantity !== undefined ? <span className="ml-2">{l.quantity} shown on eBay</span> : null}
      </div>
      {l?.notReadyReasons.length ? (
        <ul role="alert" className="list-disc pl-5 text-[var(--color-destructive)]">
          {l.notReadyReasons.map((r) => (
            <li key={r}>{r.replace(/^[a-z_]+:\s*/, '')}</li>
          ))}
        </ul>
      ) : null}
      {l?.lastError ? <p className="text-[var(--color-destructive)]">{l.lastError}</p> : null}
      <div className="flex flex-wrap items-end gap-3">
        <label>
          Listing mode
          <select aria-label="Listing mode" className="block rounded-md border border-[var(--color-border)] px-2 py-2" value={mode} onChange={(e) => setMode(e.target.value as 'auto' | 'always' | 'never')}>
            <option value="auto">Auto: the rules decide</option>
            <option value="always">Always, while it has stock</option>
            <option value="never">Never</option>
          </select>
        </label>
        <label>
          Most shown on eBay
          <Input aria-label="Most shown on eBay" value={cap} onChange={(e) => setCap(e.target.value)} placeholder="Channel default" className="w-32" />
        </label>
        <Button disabled={busy} onClick={() => onSave({ listingMode: mode === 'auto' ? null : mode, quantityCap: cap.trim() === '' ? null : Math.max(0, Math.floor(Number(cap))) })}>
          Save
        </Button>
      </div>
      <div className="flex gap-2">
        <Button variant="outline" disabled={busy} onClick={onListNow}>
          List now
        </Button>
        {live && onSync ? (
          <Button variant="outline" disabled={busy} onClick={onSync}>
            Sync now
          </Button>
        ) : null}
        {live ? (
          <Button variant="destructive" disabled={busy} onClick={onEnd}>
            End listing
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-[var(--color-muted-foreground)]">List now skips the rules but still needs the product in scope, in stock and ready. End listing also sets the mode to Never.</p>
    </div>
  );
}

export function EbayProductPanel({ productId }: { productId: string }) {
  const { channel } = useEbayChannel();
  const panel = useProductPanel(channel?.channelId, productId);
  const actions = useProductPanelActions(channel?.channelId ?? '', productId);
  const sync = useSyncListing(channel?.channelId ?? '');
  const { toast } = useToast();
  if (!channel) return <p className="text-sm">No eBay channel is set up.</p>;
  if (!panel.data) return <p className="text-sm">Loading…</p>;
  const busy = actions.save.isPending || actions.listNow.isPending || actions.end.isPending;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{channel.name}</CardTitle>
      </CardHeader>
      <CardContent>
        <ProductPanelView
          key={`${panel.data.listingMode}-${panel.data.quantityCap}`}
          data={panel.data}
          busy={busy}
          onSave={(v) => actions.save.mutate(v, { onSuccess: () => toast({ title: 'Saved. The next hourly check applies it.' }) })}
          onListNow={() =>
            actions.listNow.mutate(undefined, {
              onSuccess: (r) => toast({ title: r.outcome === 'published' ? 'Listed on eBay' : `Not listed: ${r.reason ?? r.reasons?.join('; ') ?? r.outcome}` }),
              onError: (e) => toast({ title: 'Not listed', description: e.message, variant: 'destructive' }),
            })
          }
          onSync={panel.data.listing ? () => sync.mutate(panel.data!.listing!.id, { onSuccess: (r) => toast({ title: describeSync(r) }) }) : undefined}
          onEnd={() => actions.end.mutate(undefined, { onSuccess: (r) => toast({ title: r.outcome === 'ended' ? 'Listing ended' : `Listing: ${r.outcome}` }) })}
        />
      </CardContent>
    </Card>
  );
}
