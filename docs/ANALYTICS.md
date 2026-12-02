# Store Analytics

The shops' own visitor statistics, kept in our database and shown in the
admin, in place of Google Analytics. Built December 2026.

## What is counted

| Event | Sent by | When |
|---|---|---|
| `page_view` | `SiteStats` in each shop's root layout | each new page (path change; a filter or swatch change in the query string is not a new page) |
| `product_view` | `TrackProductView` on range pages (`SwatchPicker`) and product pages | the product shown, and again when the shown variant changes |
| `add_to_cart` | `AddToCartButton` | a successful add |
| `purchase` | `PurchaseEvent` on the confirmation page | links the visit to the order; revenue comes from `customer_orders` |

Each event row (`web_events`) keeps: the shop (`channel_id`, from the
storefront's API key), the path without its query string, the product /
range / order ids, device type (from the browser string), and the visit's
**source**.

## Privacy: no cookies, no personal data

- Nothing is stored on the visitor's device and no cookie is set.
- A visitor is `sha256(daily salt | IP | browser | shop)`, cut to 32 hex
  characters. The salt is random, made the first time it's needed each day
  (`web_salts`), and deleted after two days, so the same person is a new
  visitor tomorrow and nobody can turn a hash back into an address. The IP
  and browser string are never stored.
- Visitors who turn on Global Privacy Control, or untick "Count my visits" on
  the privacy page (remembered in `localStorage` key `site_stats_opt_out`),
  send nothing.
- Bots, crawlers, link previews and headless browsers are dropped
  (`classify.ts` `isBot`).
- Detailed events are kept 13 months; daily totals (`web_daily_stats`) after
  that.
- Both privacy pages (section 9) describe this.

Because there is no cookie, "visitors" are counted per day: a person who
comes back tomorrow is counted again. Visits are therefore *daily visitors*,
added up over a range.

## Sources

`classify.ts` `sourceOf`, from the landing page's tags and referrer:

| Source | When |
|---|---|
| `email` | an `eid` (our email links), `utm_source=email`, `utm_medium=email/newsletter`, or a webmail referrer |
| `paid` | `utm_medium` cpc / ppc / paid / display |
| `search` | a search engine referrer, or `utm_medium=organic` |
| `social` | a social network referrer, or `utm_medium=social` |
| `referral` | any other site |
| `direct` | nothing to go on |

The source is set by the page that brings one (tags or an outside referrer)
and copied onto every later event from that visitor that day, so a product
viewed three pages after an email click still counts for the email. Our own
email links carry `eid=<email send id>`: the API looks the send up and stores
its campaign (`email_campaign_id`). Test sends are never credited.

The shops used to 308-redirect `/shop/…` addresses to strip `utm_*` tags
(for SEO). That lost every campaign's tags and cost email clicks a redirect;
it was removed — the pages' canonical link handles duplicate content.

## Flow

```
browser ──sendBeacon──▶ shop  POST /api/collect      (adds IP + browser, always 204)
                        shop ──▶ API POST /api/v1/storefront/events   (storefront key, 202)
                                 API: bot filter → daily visitor hash → source → web_events
```

Events in the same moment go in one request, page view first, so the visit's
source is known before the product view on that page.

## In the admin

**Analytics** (`/analytics`, sidebar; hide with `VITE_HIDDEN_SECTIONS=analytics`):
shop filter, date range (Today / 7 / 30 / 90 days or any dates), and

- totals: visitors, page views, product views, added to basket, orders (and
  the share of visitors who ordered), sales ex VAT;
- day-by-day chart and the device split;
- where visits came from (source → visitors, baskets, orders, sales) and the
  top other sites;
- email campaigns (visitors, baskets, orders, sales; links to the campaign);
- products (views, viewers, added to basket, basket rate, orders, units,
  sales) and pages.

**Orders and sales** in the totals are every non-cancelled order the shop
took in the range (`customer_orders.sales_channel_id`), tracked or not, plus
any order a tracked visit led to. Per source / campaign / product, only
orders a tracked visit led to count (the purchase event on the confirmation
page). Sales are ex VAT everywhere, like the email reports.

**Messaging → a campaign → "What happened next"** (sending / sent email
campaigns): delivered → clicked → visited the shop → viewed a product →
added to basket → ordered, each as a share of the step it follows, sales,
and the same by product. Products the email featured (its ProductGrid) are
listed first, marked "in the email", even when nobody looked.

API (signed-in admin; the Claude connector reaches them too):
`GET /api/v1/analytics/shops`, `/overview`, `/summary` (overview + sources), `/pages`, `/products`,
`/sources` (each takes `from` / `to` UK dates or `days`, `channel`, and
`limit` where it lists) and `/analytics/campaigns/:id`.

## Claude connector

Three named tools on `POST /api/mcp` (`admin:mcp` keys; docs/MCP-CONNECTOR.md):

- `admin_analytics_overview` (`from?, to?, days?, channel?`) — the totals,
  day by day, devices, sources, top sites and email campaigns
  (`GET /analytics/summary`);
- `admin_analytics_products` (same, plus `limit?`);
- `admin_analytics_campaign` (`id`) — one email campaign end to end, by product.

So "which products from the clothing email sold?" is one call.

## Nightly upkeep

Worker job `analytics-nightly`, 01:30 UK (`nightly.service.ts`):

1. Daily totals for yesterday into `web_daily_stats` — a shop-wide row per
   shop (product id all zeros) and a row per product viewed, added or
   ordered — plus any of the six days before with events but no totals.
   Re-running a day replaces it.
2. Salts older than yesterday deleted.
3. Detailed events older than 13 months deleted; the daily totals stay.

## Switches

- `STORE_SITE_STATS_DISABLED=true` on a shop turns it off (the tracker sends
  nothing and `/api/collect` drops everything).
- The shop needs its proxy to set `X-Forwarded-For` (Coolify's does); without
  an address the event is dropped.

## Code

- API: `apps/api/src/modules/analytics/` — `classify.ts` (pure), `collect.service.ts`, `collect.routes.ts`, `reports.service.ts`, `analytics-admin.routes.ts`, `nightly.service.ts`. Tables in `apps/api/src/db/schema/analytics.ts`, migration 0058.
- Admin: `apps/web/src/routes/_authed/analytics/index.tsx`, `apps/web/src/features/analytics/` (`api.ts`, `campaign-funnel.tsx`).
- Shops (same files in both): `lib/site-stats.ts`, `components/site-stats.tsx`, `app/api/collect/route.ts`, `lib/client-ip.ts`.
