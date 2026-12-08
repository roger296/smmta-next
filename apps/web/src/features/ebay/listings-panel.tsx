/**
 * Integrations → eBay → Listings: every listing with its status, quantity,
 * price, last sync and last problem; and the Not ready list grouped by reason.
 */
import * as React from 'react';
import { Link } from '@tanstack/react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import { NOT_READY_LABELS, describeBulk, describeSync, useBulkListings, useEbayListings, useEvaluateNow, useNotReady, useSyncListing, type BulkListingAction, type ListingRow, type NotReadyGroup } from './api';
import { ChannelPicker, useEbayChannel } from './channel-picker';

const STATUSES = [
  ['', 'All'],
  ['active', 'Active'],
  ['out_of_stock', 'Out of stock'],
  ['queued', 'Queued'],
  ['error', 'Error'],
  ['not_ready', 'Not ready'],
  ['ended', 'Ended'],
] as const;

const variantFor = (status: string) => (status === 'error' ? 'destructive' : status === 'active' ? 'default' : status === 'ended' || status === 'not_eligible' ? 'outline' : 'secondary');

export interface ListingsTableProps {
  rows: ListingRow[];
  onSync?: (listingId: string) => void;
  busy?: boolean;
  /** Ticked rows, for the bulk actions. */
  selected?: Set<string>;
  onSelect?: (ids: Set<string>) => void;
}

export function ListingsTable({ rows, onSync, busy, selected, onSelect }: ListingsTableProps) {
  if (rows.length === 0) return <p className="text-sm text-[var(--color-muted-foreground)]">No listings match.</p>;
  const toggle = (id: string) => {
    if (!selected || !onSelect) return;
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onSelect(next);
  };
  const allTicked = !!selected && rows.every((r) => selected.has(r.id));
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-[var(--color-muted-foreground)]">
          {onSelect ? (
            <th className="w-6">
              <input type="checkbox" aria-label="Select all" checked={allTicked} onChange={() => onSelect(allTicked ? new Set() : new Set(rows.map((r) => r.id)))} />
            </th>
          ) : null}
          <th className="py-1">Product</th>
          <th>Status</th>
          <th title="Last sent to eBay, and what would be sent now">On eBay / ours</th>
          <th>Price</th>
          <th>Delivery</th>
          <th>Last sync</th>
          <th>Problem</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const differs = r.ourQuantity != null && r.quantity != null && r.ourQuantity !== r.quantity;
          return (
            <tr key={r.id} className="border-t border-[var(--color-border)]">
              {onSelect ? (
                <td>
                  <input type="checkbox" aria-label={`Select ${r.name ?? r.stockCode ?? r.id}`} checked={!!selected?.has(r.id)} onChange={() => toggle(r.id)} />
                </td>
              ) : null}
              <td className="py-1">
                {r.productId ? (
                  <Link to="/products/$id" params={{ id: r.productId }} className="underline-offset-2 hover:underline">
                    {r.name ?? r.stockCode}
                  </Link>
                ) : r.groupId ? (
                  <Link to="/product-groups/$id" params={{ id: r.groupId }} className="underline-offset-2 hover:underline">
                    {r.name ?? 'Product group'}
                  </Link>
                ) : (
                  (r.name ?? 'Product group')
                )}
                {r.stockCode ? <span className="ml-1 text-xs text-[var(--color-muted-foreground)]">{r.stockCode}</span> : null}
              </td>
              <td>
                <Badge variant={variantFor(r.status)}>{r.statusLabel}</Badge>
              </td>
              <td data-testid={`qty-${r.id}`} className={differs ? 'font-medium text-[var(--color-destructive)]' : undefined} title={differs ? 'Different: the next sync sends ours' : undefined}>
                {r.quantity ?? '—'} / {r.ourQuantity ?? '—'}
              </td>
              <td>{r.price ? `£${r.price}` : '—'}</td>
              <td>{r.deliveryCost ? `£${r.deliveryCost}` : '—'}</td>
              <td>{r.lastSync ? new Date(r.lastSync).toLocaleString('en-GB') : '—'}</td>
              <td className="text-[var(--color-destructive)]">{r.lastError ?? (r.status === 'not_ready' ? r.notReadyReasons[0] : r.status === 'ended' ? r.endReason : '')}</td>
              <td className="space-x-2 text-right">
                {onSync && r.ebayListingId && r.status !== 'ended' ? (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => onSync(r.id)}>
                    Sync now
                  </Button>
                ) : null}
                {r.ebayUrl ? (
                  <a href={r.ebayUrl} target="_blank" rel="noreferrer" className="text-sm underline">
                    Open on eBay
                  </a>
                ) : null}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function BulkBar({ count, onAction, busy }: { count: number; onAction: (action: BulkListingAction, mode?: 'auto' | 'always' | 'never') => void; busy?: boolean }) {
  const [mode, setMode] = React.useState<'auto' | 'always' | 'never'>('auto');
  if (count === 0) return null;
  return (
    <div role="toolbar" aria-label="Bulk actions" className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--color-border)] p-2 text-sm">
      <span>{count} selected</span>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction('sync')}>
        Sync now
      </Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction('list-now')}>
        List now
      </Button>
      <Button size="sm" variant="destructive" disabled={busy} onClick={() => onAction('end')}>
        End (and set to Never)
      </Button>
      <label className="flex items-center gap-1">
        Mode
        <select aria-label="Mode" className="rounded-md border border-[var(--color-border)] px-2 py-1" value={mode} onChange={(e) => setMode(e.target.value as 'auto' | 'always' | 'never')}>
          <option value="auto">Automatic (rules decide)</option>
          <option value="always">Always list</option>
          <option value="never">Never list</option>
        </select>
      </label>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction('set-mode', mode)}>
        Set mode
      </Button>
    </div>
  );
}

export function NotReadyList({ groups }: { groups: NotReadyGroup[] }) {
  if (groups.length === 0) return <p className="text-sm text-[var(--color-muted-foreground)]">Every product that meets the rules is ready.</p>;
  return (
    <div className="space-y-4">
      {groups.map((g) => (
        <section key={g.check}>
          <h3 className="text-sm font-medium">
            {NOT_READY_LABELS[g.check] ?? g.check} ({g.count})
          </h3>
          <ul className="text-sm">
            {g.items.map((it, i) => (
              <li key={`${it.productId}-${i}`}>
                {it.productId ? (
                  <Link to="/products/$id" params={{ id: it.productId }} className="underline-offset-2 hover:underline">
                    {it.name ?? it.stockCode ?? 'Product'}
                  </Link>
                ) : (
                  it.name
                )}
                : {it.reason.replace(/^[a-z_]+:\s*/, '')}
                {it.live ? <span className="ml-1 text-xs text-[var(--color-muted-foreground)]">(still live on eBay)</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function ListingsPanel() {
  const { channel, channels, select } = useEbayChannel();
  const [status, setStatus] = React.useState('');
  const [q, setQ] = React.useState('');
  const listings = useEbayListings(channel?.channelId, { status: status || undefined, q: q || undefined });
  const evaluate = useEvaluateNow(channel?.channelId ?? '');
  const sync = useSyncListing(channel?.channelId ?? '');
  const bulk = useBulkListings(channel?.channelId ?? '');
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const { toast } = useToast();
  if (!channel) return <p className="text-sm">No eBay channel is set up.</p>;
  return (
    <div className="space-y-4">
      <ChannelPicker channels={channels} value={channel.channelId} onChange={select} />
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-sm">
          Status
          <select aria-label="Status" className="block rounded-md border border-[var(--color-border)] px-2 py-2" value={status} onChange={(e) => setStatus(e.target.value)}>
            {STATUSES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Search
          <Input aria-label="Search listings" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, stock code or eBay number" className="w-72" />
        </label>
        <Button variant="outline" disabled={evaluate.isPending} onClick={() => evaluate.mutate(undefined, { onSuccess: (r) => toast({ title: `Checked ${r.looked} products: ${r.queued} to list, ${r.ended} to end, ${r.notReady} not ready` }) })}>
          Check now
        </Button>
      </div>
      <BulkBar
        count={selected.size}
        busy={bulk.isPending}
        onAction={(action, mode) =>
          bulk.mutate(
            { action, listingIds: [...selected], mode },
            { onSuccess: (r) => { toast({ title: describeBulk(r) }); setSelected(new Set()); }, onError: (e) => toast({ title: 'Not done', description: e.message, variant: 'destructive' }) },
          )
        }
      />
      <ListingsTable
        rows={listings.data ?? []}
        busy={sync.isPending}
        selected={selected}
        onSelect={setSelected}
        onSync={(id) => sync.mutate(id, { onSuccess: (r) => toast({ title: describeSync(r) }), onError: (e) => toast({ title: 'Not synced', description: e.message, variant: 'destructive' }) })}
      />
    </div>
  );
}

export function NotReadyPanel() {
  const { channel, channels, select } = useEbayChannel();
  const groups = useNotReady(channel?.channelId);
  if (!channel) return <p className="text-sm">No eBay channel is set up.</p>;
  return (
    <div className="space-y-4">
      <ChannelPicker channels={channels} value={channel.channelId} onChange={select} />
      <Card>
        <CardHeader>
          <CardTitle>Not ready</CardTitle>
          <CardDescription>Products that meet the listing rules but would be refused by eBay. Fix the product, or the category mapping or delivery costs, and the next hourly check lists it.</CardDescription>
        </CardHeader>
        <CardContent>
          <NotReadyList groups={groups.data ?? []} />
        </CardContent>
      </Card>
    </div>
  );
}
