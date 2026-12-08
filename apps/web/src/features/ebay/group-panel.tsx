/**
 * The eBay panel on a product group page: the group-level listing mode (each
 * product can still override it) and the group's eBay listing or listings
 * (a group larger than eBay's limit is split by colour).
 */
import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import { useGroupPanel, useSaveGroupMode, type GroupPanel } from './api';
import { useEbayChannel } from './channel-picker';

export function GroupPanelView({ data, onSave, busy }: { data: GroupPanel; onSave: (mode: 'auto' | 'always' | 'never') => void; busy?: boolean }) {
  const [mode, setMode] = React.useState(data.listingMode);
  return (
    <div className="space-y-3 text-sm">
      {data.listings.length === 0 ? (
        <p className="text-[var(--color-muted-foreground)]">Not on eBay as one listing. Its products may be listed singly (see each product’s eBay tab).</p>
      ) : (
        <ul className="space-y-1">
          {data.listings.map((l) => (
            <li key={l.id}>
              <Badge>{l.statusLabel}</Badge> {l.part ? `Part ${l.part.replace('p', '')}: ` : ''}
              {l.variations} variation{l.variations === 1 ? '' : 's'}, {l.quantity} available
              {l.ebayUrl ? (
                <a href={l.ebayUrl} target="_blank" rel="noreferrer" className="ml-2 underline">
                  Open on eBay
                </a>
              ) : null}
              {l.notReadyReasons.length ? <span className="ml-2 text-[var(--color-destructive)]">{l.notReadyReasons.join('; ')}</span> : null}
              {l.lastError ? <span className="ml-2 text-[var(--color-destructive)]">{l.lastError}</span> : null}
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-2">
        <label>
          Listing mode for the group
          <select aria-label="Listing mode for the group" className="block rounded-md border border-[var(--color-border)] px-2 py-2" value={mode} onChange={(e) => setMode(e.target.value as 'auto' | 'always' | 'never')}>
            <option value="auto">Auto: the rules decide</option>
            <option value="always">Always, while it has stock</option>
            <option value="never">Never</option>
          </select>
        </label>
        <Button disabled={busy} onClick={() => onSave(mode)}>
          Save
        </Button>
      </div>
    </div>
  );
}

export function EbayGroupPanel({ groupId }: { groupId: string }) {
  const { channel } = useEbayChannel();
  const panel = useGroupPanel(channel?.channelId, groupId);
  const save = useSaveGroupMode(channel?.channelId ?? '', groupId);
  const { toast } = useToast();
  if (!channel || !panel.data) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{channel.name}</CardTitle>
        <CardDescription>A group with sizes or colours becomes one eBay listing with a variation for each product.</CardDescription>
      </CardHeader>
      <CardContent>
        <GroupPanelView key={panel.data.listingMode} data={panel.data} busy={save.isPending} onSave={(m) => save.mutate(m, { onSuccess: () => toast({ title: 'Saved. The next hourly check applies it.' }) })} />
      </CardContent>
    </Card>
  );
}
