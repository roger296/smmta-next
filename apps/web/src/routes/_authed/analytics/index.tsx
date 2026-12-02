import { useState } from 'react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  gbp,
  pct,
  rate,
  shortDay,
  showColour,
  SOURCE_LABELS,
  ukDate,
  useAnalyticsOverview,
  useAnalyticsPages,
  useAnalyticsProducts,
  useAnalyticsShops,
  useAnalyticsSources,
  type RangeParams,
} from '@/features/analytics/api';

/**
 * Store Analytics (docs/ANALYTICS.md): the shops' own visitor statistics —
 * visitors, pages, products, where visits came from and which emails sold.
 * Cookieless, so visitors are counted per day.
 */
export const Route = createFileRoute('/_authed/analytics/')({ component: AnalyticsPage });

const PRESETS = [
  { label: 'Today', days: 1 },
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
] as const;

const selectClass = 'h-9 rounded-md border border-[var(--color-border)] bg-transparent px-2 text-sm';

function Stat({ label, value, note }: { label: string; value: string | number; note?: string }) {
  return (
    <div className="rounded-md border border-[var(--color-border)] p-3">
      <p className="text-xs text-[var(--color-muted-foreground)]">{label}</p>
      <p className="text-2xl font-semibold">{typeof value === 'number' ? value.toLocaleString('en-GB') : value}</p>
      {note ? <p className="text-xs text-[var(--color-muted-foreground)]">{note}</p> : null}
    </div>
  );
}

function AnalyticsPage() {
  const [range, setRange] = useState<RangeParams>({ from: ukDate(29), to: ukDate(0) });
  const shops = useAnalyticsShops();
  const overview = useAnalyticsOverview(range);
  const pages = useAnalyticsPages(range);
  const products = useAnalyticsProducts(range);
  const sources = useAnalyticsSources(range);
  const o = overview.data;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">Analytics</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          The shops&rsquo; own visitor statistics: no cookies, no Google. Visitors are counted per day.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2" data-testid="analytics-filters">
        <select aria-label="Shop" className={selectClass} value={range.channel ?? ''} onChange={(e) => setRange({ ...range, channel: e.target.value || undefined })}>
          <option value="">All shops</option>
          {(shops.data ?? []).map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            className={`h-9 rounded-md border px-3 text-sm ${range.from === ukDate(p.days - 1) && range.to === ukDate(0) ? 'border-[var(--color-primary)] font-medium' : 'border-[var(--color-border)]'}`}
            onClick={() => setRange({ ...range, from: ukDate(p.days - 1), to: ukDate(0) })}
          >
            {p.label}
          </button>
        ))}
        <Input aria-label="From" type="date" className="w-40" value={range.from} max={range.to} onChange={(e) => e.target.value && setRange({ ...range, from: e.target.value })} />
        <span className="text-sm">to</span>
        <Input aria-label="To" type="date" className="w-40" value={range.to} min={range.from} onChange={(e) => e.target.value && setRange({ ...range, to: e.target.value })} />
      </div>

      {overview.error ? <p className="text-sm text-red-600">Couldn&rsquo;t load the figures.</p> : null}
      {!o && !overview.error ? <p className="text-sm">Loading…</p> : null}

      {o ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-6" data-testid="analytics-totals">
            <Stat label="Visitors" value={o.visitors} note="daily visitors" />
            <Stat label="Page views" value={o.pageViews} note={o.visitors ? `${(o.pageViews / o.visitors).toFixed(1)} per visitor` : undefined} />
            <Stat label="Product views" value={o.productViews} />
            <Stat label="Added to basket" value={o.addToCarts} />
            <Stat label="Orders" value={o.orders} note={`${pct(o.conversionRate, 2)} of visitors`} />
            <Stat label="Sales (ex VAT)" value={gbp(o.salesExVat)} />
          </div>

          <Card>
            <CardHeader><CardTitle className="text-base">Day by day</CardTitle></CardHeader>
            <CardContent>
              {o.daily.length === 0 ? (
                <p className="text-sm text-[var(--color-muted-foreground)]">No visits in this period yet.</p>
              ) : (
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={o.daily.map((d) => ({ day: shortDay(d.day), Visitors: d.visitors, 'Added to basket': d.addToCarts, Orders: d.orders }))}>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="day" fontSize={12} />
                      <YAxis allowDecimals={false} fontSize={12} />
                      <Tooltip />
                      <Legend />
                      <Line type="monotone" dataKey="Visitors" stroke="#3B5266" dot={false} />
                      <Line type="monotone" dataKey="Added to basket" stroke="#E8537A" dot={false} />
                      <Line type="monotone" dataKey="Orders" stroke="#2F855A" dot={false} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              )}
              {o.devices.length > 0 ? (
                <p className="mt-2 text-sm">
                  Devices: {o.devices.map((d) => `${d.device} ${rate(d.visitors, o.visitors)}`).join(' · ')}
                </p>
              ) : null}
            </CardContent>
          </Card>
        </>
      ) : null}

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader><CardTitle className="text-base">Where visits came from</CardTitle></CardHeader>
          <CardContent className="text-sm">
            {sources.data && sources.data.bySource.length > 0 ? (
              <table className="w-full" data-testid="analytics-sources">
                <thead>
                  <tr className="text-left text-xs text-[var(--color-muted-foreground)]"><th className="py-1">Source</th><th>Visitors</th><th>Baskets</th><th>Orders</th><th>Sales</th></tr>
                </thead>
                <tbody>
                  {sources.data.bySource.map((s) => (
                    <tr key={s.source} className="border-t border-[var(--color-border)]">
                      <td className="py-1">{SOURCE_LABELS[s.source] ?? s.source}</td>
                      <td>{s.visitors}</td>
                      <td>{s.addToCarts}</td>
                      <td>{s.orders}</td>
                      <td>{gbp(s.salesExVat)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-[var(--color-muted-foreground)]">Nothing yet.</p>
            )}
            {sources.data && sources.data.referrers.length > 0 ? (
              <p className="mt-3">Top sites: {sources.data.referrers.slice(0, 8).map((r) => `${r.host} (${r.visitors})`).join(' · ')}</p>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-base">Email campaigns</CardTitle></CardHeader>
          <CardContent className="text-sm">
            {sources.data && sources.data.campaigns.length > 0 ? (
              <table className="w-full">
                <thead>
                  <tr className="text-left text-xs text-[var(--color-muted-foreground)]"><th className="py-1">Campaign</th><th>Visitors</th><th>Baskets</th><th>Orders</th><th>Sales</th></tr>
                </thead>
                <tbody>
                  {sources.data.campaigns.map((c) => (
                    <tr key={c.campaignId} className="border-t border-[var(--color-border)]">
                      <td className="py-1 pr-2">
                        <Link to="/messaging/campaigns/$id" params={{ id: c.campaignId }} className="underline">{c.name}</Link>
                      </td>
                      <td>{c.visitors}</td>
                      <td>{c.addToCarts}</td>
                      <td>{c.orders}</td>
                      <td>{gbp(c.salesExVat)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-[var(--color-muted-foreground)]">No visits from emails in this period.</p>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader><CardTitle className="text-base">Products</CardTitle></CardHeader>
        <CardContent className="text-sm">
          {products.data && products.data.length > 0 ? (
            <table className="w-full" data-testid="analytics-products">
              <thead>
                <tr className="text-left text-xs text-[var(--color-muted-foreground)]">
                  <th className="py-1">Product</th><th>Views</th><th>Viewers</th><th>Added to basket</th><th>Basket rate</th><th>Orders</th><th>Units</th><th>Sales (ex VAT)</th>
                </tr>
              </thead>
              <tbody>
                {products.data.map((p) => (
                  <tr key={p.productId} className="border-t border-[var(--color-border)]">
                    <td className="py-1 pr-2">{p.name}{showColour(p) ? <span className="text-[var(--color-muted-foreground)]"> · {p.colour}</span> : null}</td>
                    <td>{p.views}</td>
                    <td>{p.viewers}</td>
                    <td>{p.addToCarts}</td>
                    <td>{rate(p.addToCarts, p.viewers)}</td>
                    <td>{p.orders}</td>
                    <td>{p.units}</td>
                    <td>{gbp(p.salesExVat)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-[var(--color-muted-foreground)]">No product views in this period.</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">Pages</CardTitle></CardHeader>
        <CardContent className="text-sm">
          {pages.data && pages.data.length > 0 ? (
            <table className="w-full">
              <thead>
                <tr className="text-left text-xs text-[var(--color-muted-foreground)]"><th className="py-1">Page</th><th>Views</th><th>Visitors</th></tr>
              </thead>
              <tbody>
                {pages.data.map((p) => (
                  <tr key={p.path} className="border-t border-[var(--color-border)]">
                    <td className="break-all py-1 pr-2">{p.path}</td>
                    <td>{p.views}</td>
                    <td>{p.visitors}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-[var(--color-muted-foreground)]">No page views in this period.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
