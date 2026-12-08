/**
 * Integrations → eBay → Categories and specifics: our categories against
 * eBay's, the required item specifics, default values, and the size map.
 * Mapping is always a person's choice; eBay's suggestions are only offered.
 */
import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import {
  useCategoryAspects,
  useCategorySizes,
  useCategorySuggestions,
  useEbayCategories,
  useMapCategory,
  useSaveSizeMap,
  useUnmapCategory,
  type CategoryRow,
} from './api';
import { ChannelPicker, useEbayChannel } from './channel-picker';

export function CategoryList({ rows, selected, onSelect }: { rows: CategoryRow[]; selected: string | null; onSelect: (id: string) => void }) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-[var(--color-muted-foreground)]">
          <th className="py-1">Our category</th>
          <th>Products</th>
          <th>eBay category</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((c) => (
          <tr key={c.categoryId} className={`cursor-pointer border-t border-[var(--color-border)] ${selected === c.categoryId ? 'bg-[var(--color-accent)]' : ''}`} onClick={() => onSelect(c.categoryId)}>
            <td className="py-1">
              {c.parentId ? <span className="text-[var(--color-muted-foreground)]">— </span> : null}
              {c.name}
            </td>
            <td>{c.productCount}</td>
            <td>
              {c.mapping ? (
                <span>
                  {c.mapping.ebayCategoryName ?? c.mapping.ebayCategoryId}
                  {c.mapping.requiredAspects.length ? <span className="ml-2 text-xs text-[var(--color-muted-foreground)]">needs {c.mapping.requiredAspects.join(', ')}</span> : null}
                </span>
              ) : (
                <Badge variant="outline">Not mapped</Badge>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function CategoryDetail({ channelId, row }: { channelId: string; row: CategoryRow }) {
  const [q, setQ] = React.useState(row.name);
  const [manualId, setManualId] = React.useState('');
  const suggestions = useCategorySuggestions(channelId, row.categoryId, q);
  const aspects = useCategoryAspects(channelId, row.mapping ? row.categoryId : null);
  const sizes = useCategorySizes(channelId, row.mapping ? row.categoryId : null);
  const map = useMapCategory(channelId);
  const unmap = useUnmapCategory(channelId);
  const saveSizes = useSaveSizeMap(channelId, row.categoryId);
  const [defaults, setDefaults] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(row.mapping?.defaultAspects ?? {}).map(([k, v]) => [k, v.join(', ')])),
  );
  const [sizeEdits, setSizeEdits] = React.useState<Record<string, string>>(row.mapping?.sizeMap ?? {});
  const { toast } = useToast();
  const done = (title: string) => ({ onSuccess: () => toast({ title }), onError: (e: Error) => toast({ title: 'Not saved', description: e.message, variant: 'destructive' as const }) });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{row.name}</CardTitle>
        <CardDescription>{row.mapping ? `Mapped to eBay category ${row.mapping.ebayCategoryName ?? row.mapping.ebayCategoryId}.` : 'Not mapped: its products are held back from eBay as Not ready.'}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <section className="space-y-2">
          <h3 className="text-sm font-medium">eBay’s suggestions</h3>
          <Input aria-label="Search eBay categories" value={q} onChange={(e) => setQ(e.target.value)} />
          <ul className="space-y-1 text-sm">
            {(suggestions.data ?? []).map((s) => (
              <li key={s.categoryId} className="flex items-center justify-between gap-2">
                <span>
                  <span className="text-[var(--color-muted-foreground)]">{s.path.join(' › ')} › </span>
                  {s.categoryName} ({s.categoryId})
                </span>
                <Button size="sm" variant="outline" onClick={() => map.mutate({ categoryId: row.categoryId, ebayCategoryId: s.categoryId, ebayCategoryName: s.categoryName }, done('Category mapped'))}>
                  Use this
                </Button>
              </li>
            ))}
          </ul>
          <div className="flex items-end gap-2">
            <label className="text-sm">
              Or enter an eBay category number
              <Input aria-label="eBay category number" value={manualId} onChange={(e) => setManualId(e.target.value)} className="w-40" />
            </label>
            <Button size="sm" disabled={!/^\d+$/.test(manualId)} onClick={() => map.mutate({ categoryId: row.categoryId, ebayCategoryId: manualId }, done('Category mapped'))}>
              Map
            </Button>
            {row.mapping ? (
              <Button size="sm" variant="ghost" onClick={() => unmap.mutate(row.categoryId, done('Mapping removed'))}>
                Remove mapping
              </Button>
            ) : null}
          </div>
        </section>

        {row.mapping ? (
          <section className="space-y-2">
            <h3 className="text-sm font-medium">Item specifics</h3>
            <p className="text-xs text-[var(--color-muted-foreground)]">Default values apply to every product in this category unless the product has its own. Separate several values with commas.</p>
            <table className="w-full text-sm">
              <tbody>
                {(aspects.data ?? [])
                  .filter((a) => a.required || a.usage === 'RECOMMENDED')
                  .map((a) => (
                    <tr key={a.name} className="border-t border-[var(--color-border)]">
                      <td className="py-1">
                        {a.name} {a.required ? <Badge variant="destructive">Required</Badge> : <Badge variant="outline">Recommended</Badge>}
                      </td>
                      <td>
                        <Input aria-label={`Default ${a.name}`} value={defaults[a.name] ?? ''} onChange={(e) => setDefaults({ ...defaults, [a.name]: e.target.value })} />
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
            <Button
              size="sm"
              onClick={() =>
                map.mutate(
                  {
                    categoryId: row.categoryId,
                    ebayCategoryId: row.mapping!.ebayCategoryId,
                    defaultAspects: Object.fromEntries(
                      Object.entries(defaults)
                        .map(([k, v]) => [k, v.split(',').map((x) => x.trim()).filter(Boolean)] as const)
                        .filter(([, v]) => v.length > 0),
                    ),
                  },
                  done('Default values saved'),
                )
              }
            >
              Save default values
            </Button>
          </section>
        ) : null}

        {row.mapping && (sizes.data ?? []).length > 0 ? (
          <section className="space-y-2">
            <h3 className="text-sm font-medium">Sizes</h3>
            <p className="text-xs text-[var(--color-muted-foreground)]">eBay only accepts its own size values in clothing categories. A size with no eBay value holds that variant back.</p>
            <table className="w-full text-sm">
              <tbody>
                {(sizes.data ?? []).map((s) => (
                  <tr key={s.size} className="border-t border-[var(--color-border)]">
                    <td className="py-1">{s.size}</td>
                    <td>
                      <Input aria-label={`eBay size for ${s.size}`} placeholder={s.ebayValue ?? 'Not mapped'} value={sizeEdits[s.size] ?? ''} onChange={(e) => setSizeEdits({ ...sizeEdits, [s.size]: e.target.value })} />
                    </td>
                    <td>{s.ebayValue ? s.ebayValue : <Badge variant="destructive">Not mapped</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Button size="sm" onClick={() => saveSizes.mutate(sizeEdits, done('Size map saved'))}>
              Save sizes
            </Button>
          </section>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function CategoriesPanel() {
  const { channel, channels, select } = useEbayChannel();
  const { data, isLoading } = useEbayCategories(channel?.channelId);
  const [selected, setSelected] = React.useState<string | null>(null);
  if (!channel) return <p className="text-sm">No eBay channel is set up.</p>;
  if (isLoading || !data) return <p className="text-sm">Loading…</p>;
  const row = data.find((c) => c.categoryId === selected);
  return (
    <div className="space-y-4">
      <ChannelPicker channels={channels} value={channel.channelId} onChange={select} />
      <div className="grid gap-4 lg:grid-cols-2">
        <CategoryList rows={data} selected={selected} onSelect={setSelected} />
        {row ? <CategoryDetail key={row.categoryId} channelId={channel.channelId} row={row} /> : <p className="text-sm text-[var(--color-muted-foreground)]">Choose a category to map it.</p>}
      </div>
    </div>
  );
}
