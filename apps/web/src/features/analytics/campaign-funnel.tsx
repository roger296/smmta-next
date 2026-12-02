/**
 * "What happened next" on a campaign's report: from the email to the shop,
 * the basket and the order, and the same for each product (Store Analytics).
 */
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { gbp, rate, showColour, useCampaignAnalytics } from './api';

export function funnelSteps(f: NonNullable<ReturnType<typeof useCampaignAnalytics>['data']>['funnel']) {
  return [
    { label: 'Delivered', value: f.delivered, note: rate(f.delivered, f.sent) + ' of sent' },
    { label: 'Clicked', value: f.clicked, note: rate(f.clicked, f.delivered) + ' of delivered' },
    { label: 'Visited the shop', value: f.visitors, note: 'daily visitors' },
    { label: 'Viewed a product', value: f.productViewers, note: rate(f.productViewers, f.visitors) + ' of visitors' },
    { label: 'Added to basket', value: f.basketVisitors, note: rate(f.basketVisitors, f.visitors) + ' of visitors' },
    { label: 'Ordered', value: f.orders, note: rate(f.orders, f.visitors) + ' of visitors' },
  ];
}

export function CampaignFunnel({ campaignId }: { campaignId: string }) {
  const { data, error } = useCampaignAnalytics(campaignId);
  return (
    <Card data-testid="campaign-funnel">
      <CardHeader>
        <CardTitle className="text-base">What happened next</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {error ? <p className="text-red-600">Couldn&rsquo;t load the shop figures.</p> : null}
        {!data && !error ? <p>Loading…</p> : null}
        {data ? (
          <>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-6">
              {funnelSteps(data.funnel).map((s) => (
                <div key={s.label} className="rounded-md border border-[var(--color-border)] p-2">
                  <p className="text-xs text-[var(--color-muted-foreground)]">{s.label}</p>
                  <p className="text-lg font-semibold">{s.value.toLocaleString('en-GB')}</p>
                  <p className="text-xs text-[var(--color-muted-foreground)]">{s.note}</p>
                </div>
              ))}
            </div>
            <p>
              Sales from this email&rsquo;s visits: <strong>{gbp(data.funnel.salesExVat)}</strong> ex VAT · {data.funnel.productViews} product views · {data.funnel.addToCarts} added to basket
            </p>
            {data.products.length > 0 ? (
              <table className="w-full">
                <thead>
                  <tr className="text-left text-xs text-[var(--color-muted-foreground)]">
                    <th className="py-1">Product</th>
                    <th>Views</th>
                    <th>Added to basket</th>
                    <th>Orders</th>
                    <th>Units</th>
                    <th>Sales (ex VAT)</th>
                  </tr>
                </thead>
                <tbody>
                  {data.products.map((p) => (
                    <tr key={p.productId} className="border-t border-[var(--color-border)]">
                      <td className="py-1 pr-2">
                        {p.name}
                        {showColour(p) ? <span className="text-[var(--color-muted-foreground)]"> · {p.colour}</span> : null}
                        {p.featured ? <span className="ml-2 rounded bg-[var(--color-muted)] px-1.5 py-0.5 text-xs">in the email</span> : null}
                      </td>
                      <td>{p.views}</td>
                      <td>{p.addToCarts}</td>
                      <td>{p.orders}</td>
                      <td>{p.units}</td>
                      <td>{gbp(p.salesExVat)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-[var(--color-muted-foreground)]">No product visits from this email yet.</p>
            )}
            <p className="text-xs text-[var(--color-muted-foreground)]">
              From the shops&rsquo; own visitor statistics since {data.range.from}. A visit counts for this email when it arrived from one of its links, including the pages viewed after. Visitors are counted per day (no cookies).
            </p>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
