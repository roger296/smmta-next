/**
 * Integrations → eBay → Scope and rules. Scope says what may go to eBay;
 * rules say when. Every change can be previewed (how many products it would
 * add or remove) before it is saved.
 */
import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import {
  SCOPE_LEVEL_LABELS,
  useAddScopeEntry,
  useListingRules,
  useRemoveScopeEntry,
  useSaveRule,
  useScopeEntries,
  useScopePreview,
  useToggleScopeEntry,
  type ListingRuleRow,
  type ScopeEntryInput,
  type ScopeLevel,
  type ScopePreview,
} from './api';
import { ChannelPicker, useEbayChannel } from './channel-picker';

const LEVELS: ScopeLevel[] = ['everything', 'store', 'supplier', 'category', 'brand', 'group', 'product'];

export function ScopeEntryForm({ onPreview, onSave, preview, busy }: { onPreview: (e: ScopeEntryInput) => void; onSave: (e: ScopeEntryInput) => void; preview: ScopePreview | null; busy?: boolean }) {
  const [entry, setEntry] = React.useState<ScopeEntryInput>({ level: 'category', refId: '', action: 'include', note: '' });
  const [error, setError] = React.useState<string | null>(null);
  const check = (): ScopeEntryInput | null => {
    if (entry.level !== 'everything' && !entry.refId.trim()) {
      setError(entry.level === 'brand' ? 'Type the brand name.' : `Paste the ${SCOPE_LEVEL_LABELS[entry.level].toLowerCase()}'s id (from its page address).`);
      return null;
    }
    setError(null);
    return { ...entry, refId: entry.level === 'everything' ? '' : entry.refId.trim() };
  };
  return (
    <form className="space-y-2" onSubmit={(e) => e.preventDefault()} aria-label="Add a scope entry">
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-sm">
          Action
          <select aria-label="Action" className="block rounded-md border border-[var(--color-border)] px-2 py-2" value={entry.action} onChange={(e) => setEntry({ ...entry, action: e.target.value as 'include' | 'exclude' })}>
            <option value="include">Include</option>
            <option value="exclude">Exclude</option>
          </select>
        </label>
        <label className="text-sm">
          Level
          <select aria-label="Level" className="block rounded-md border border-[var(--color-border)] px-2 py-2" value={entry.level} onChange={(e) => setEntry({ ...entry, level: e.target.value as ScopeLevel })}>
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {SCOPE_LEVEL_LABELS[l]}
              </option>
            ))}
          </select>
        </label>
        {entry.level !== 'everything' ? (
          <label className="text-sm">
            {entry.level === 'brand' ? 'Brand' : 'Id'}
            <Input aria-label={entry.level === 'brand' ? 'Brand' : 'Id'} value={entry.refId} onChange={(e) => setEntry({ ...entry, refId: e.target.value })} className="w-80" />
          </label>
        ) : null}
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => {
            const e = check();
            if (e) onPreview(e);
          }}
        >
          Preview
        </Button>
        <Button
          type="button"
          disabled={busy || !preview}
          onClick={() => {
            const e = check();
            if (e) onSave(e);
          }}
        >
          Save
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-[var(--color-destructive)]">
          {error}
        </p>
      ) : null}
      {preview ? (
        <p role="status" className="text-sm">
          In scope now: {preview.before}. After this change: {preview.after} ({preview.added} added, {preview.removed} removed).
        </p>
      ) : (
        <p className="text-sm text-[var(--color-muted-foreground)]">Preview a change to see how many products it adds or removes before saving.</p>
      )}
    </form>
  );
}

function RuleRow({ rule, onSave }: { rule: ListingRuleRow; onSave: (body: Record<string, unknown>) => void }) {
  const [minFreeStock, setMin] = React.useState(String(rule.minFreeStock));
  const [maxPrice, setMax] = React.useState(rule.maxPrice ?? '');
  return (
    <tr className="border-t border-[var(--color-border)]">
      <td className="py-1">{rule.name}</td>
      <td>{rule.source === 'warehouse' ? 'Our warehouse' : 'Supplier'}</td>
      <td>
        over <Input aria-label={`Free stock over for ${rule.name}`} value={minFreeStock} onChange={(e) => setMin(e.target.value)} className="inline-block w-20" />
      </td>
      <td>
        under £<Input aria-label={`Price under for ${rule.name}`} value={maxPrice} onChange={(e) => setMax(e.target.value)} className="inline-block w-24" />
      </td>
      <td>{rule.maxSnapshotAgeHours ? `supplier figure under ${Number(rule.maxSnapshotAgeHours)} hours old` : '—'}</td>
      <td>{rule.isActive ? <Badge>On</Badge> : <Badge variant="outline">Off</Badge>}</td>
      <td className="space-x-1 text-right">
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            onSave({
              name: rule.name,
              source: rule.source,
              minFreeStock: Number(minFreeStock) || 0,
              maxPrice: maxPrice ? Number(maxPrice) : null,
              minPrice: rule.minPrice ? Number(rule.minPrice) : null,
              maxSnapshotAgeHours: rule.maxSnapshotAgeHours ? Number(rule.maxSnapshotAgeHours) : null,
              storeChannelId: rule.storeChannelId,
              supplierId: rule.supplierId,
              categoryId: rule.categoryId,
              brand: rule.brand,
              isActive: rule.isActive,
            })
          }
        >
          Save
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            onSave({
              name: rule.name,
              source: rule.source,
              minFreeStock: rule.minFreeStock,
              maxPrice: rule.maxPrice ? Number(rule.maxPrice) : null,
              minPrice: rule.minPrice ? Number(rule.minPrice) : null,
              maxSnapshotAgeHours: rule.maxSnapshotAgeHours ? Number(rule.maxSnapshotAgeHours) : null,
              storeChannelId: rule.storeChannelId,
              supplierId: rule.supplierId,
              categoryId: rule.categoryId,
              brand: rule.brand,
              isActive: !rule.isActive,
            })
          }
        >
          {rule.isActive ? 'Turn off' : 'Turn on'}
        </Button>
      </td>
    </tr>
  );
}

export function ScopeRulesPanel() {
  const { channel, channels, select } = useEbayChannel();
  const channelId = channel?.channelId ?? '';
  const entries = useScopeEntries(channel?.channelId);
  const rules = useListingRules(channel?.channelId);
  const preview = useScopePreview(channelId);
  const add = useAddScopeEntry(channelId);
  const remove = useRemoveScopeEntry(channelId);
  const toggle = useToggleScopeEntry(channelId);
  const saveRule = useSaveRule(channelId);
  const { toast } = useToast();
  if (!channel) return <p className="text-sm">No eBay channel is set up.</p>;
  return (
    <div className="space-y-4">
      <ChannelPicker channels={channels} value={channel.channelId} onChange={select} />
      <Card>
        <CardHeader>
          <CardTitle>Scope</CardTitle>
          <CardDescription>Nothing goes to eBay until an entry includes it. The most specific entry wins (product, group, brand, category, supplier, store, everything); at the same level, exclude beats include.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[var(--color-muted-foreground)]">
                <th className="py-1">Entry</th>
                <th>Covers</th>
                <th>State</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(entries.data ?? []).map((e) => (
                <tr key={e.id} className="border-t border-[var(--color-border)]">
                  <td className="py-1">
                    {e.action === 'include' ? 'Include' : 'Exclude'} {SCOPE_LEVEL_LABELS[e.level].toLowerCase()} {e.refId ? <code className="text-xs">{e.refId}</code> : null}
                  </td>
                  <td>{e.covers} products</td>
                  <td>{e.isActive ? <Badge>On</Badge> : <Badge variant="outline">Off</Badge>}</td>
                  <td className="space-x-1 text-right">
                    <Button size="sm" variant="ghost" onClick={() => preview.mutate({ removeIds: [e.id] }, { onSuccess: (p) => toast({ title: `Removing it would leave ${p.after} products in scope (${p.removed} removed)` }) })}>
                      Preview removal
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => toggle.mutate({ entryId: e.id, isActive: !e.isActive })}>
                      {e.isActive ? 'Turn off' : 'Turn on'}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => remove.mutate(e.id)}>
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
              {(entries.data ?? []).length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-2 text-[var(--color-muted-foreground)]">
                    No scope entries: nothing will be listed.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
          <ScopeEntryForm
            busy={preview.isPending || add.isPending}
            preview={preview.data ?? null}
            onPreview={(e) => preview.mutate({ add: [e] })}
            onSave={(e) =>
              add.mutate(e, {
                onSuccess: () => {
                  preview.reset();
                  toast({ title: 'Scope saved. The next hourly check applies it.' });
                },
                onError: (err) => toast({ title: 'Not saved', description: err.message, variant: 'destructive' }),
              })
            }
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Listing rules</CardTitle>
          <CardDescription>A product in scope is listed when it meets any rule that is on. Prices include VAT. A listed product stays listed as its stock falls, down to zero.</CardDescription>
        </CardHeader>
        <CardContent>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[var(--color-muted-foreground)]">
                <th className="py-1">Rule</th>
                <th>Source</th>
                <th>Free stock</th>
                <th>eBay price</th>
                <th>Also</th>
                <th>State</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(rules.data ?? []).map((r) => (
                <RuleRow key={r.id} rule={r} onSave={(body) => saveRule.mutate({ id: r.id, body }, { onSuccess: () => toast({ title: 'Rule saved' }), onError: (e) => toast({ title: 'Not saved', description: e.message, variant: 'destructive' }) })} />
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>
    </div>
  );
}
