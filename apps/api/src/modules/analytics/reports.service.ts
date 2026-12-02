/**
 * Store Analytics reports (docs/ANALYTICS.md): what the admin's Analytics
 * page, the campaign reports and the Claude connector show.
 *
 * Days are UK days (Europe/London). Visitors are counted per day — there is
 * no cookie — so a range's "visitors" is the sum of each day's visitors.
 * Sales are ex VAT (order_total / line_total), like the email reports.
 * Cancelled orders never count.
 */
import { sql, type SQL } from 'drizzle-orm';
import { getDb } from '../../config/database.js';

export interface Range {
  /** Inclusive UK dates, YYYY-MM-DD. */
  from: string;
  to: string;
  /** One shop (sales channel id), or every shop when null. */
  channelId: string | null;
}

const TZ = 'Europe/London';
const num = (v: unknown) => (v == null ? 0 : Number(v));
const money = (v: unknown) => Math.round(num(v) * 100) / 100;

/** The last `days` UK days up to today. */
export function lastDays(days: number, now = new Date()): { from: string; to: string } {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  const to = fmt.format(now);
  const from = fmt.format(new Date(now.getTime() - (days - 1) * 86_400_000));
  return { from, to };
}

async function rows<T>(q: SQL): Promise<T[]> {
  return (await getDb().execute(q)).rows as T[];
}

/** web_events in the range (alias e). */
function inRange(r: Range): SQL {
  const shop = r.channelId ? sql`and e.channel_id = ${r.channelId}` : sql``;
  return sql`e.occurred_at >= (${r.from}::date)::timestamp at time zone ${TZ}
    and e.occurred_at < ((${r.to}::date + 1)::timestamp at time zone ${TZ}) ${shop}`;
}

/** Orders a tracked visit led to: one row per (order, the visit's source / campaign). */
function visitOrders(r: Range): SQL {
  return sql`select distinct on (e.order_id) e.order_id, e.source, e.email_campaign_id, e.referrer_host, e.visitor, (e.occurred_at at time zone ${TZ})::date as day
    from web_events e join customer_orders o on o.id = e.order_id and o.status <> 'CANCELLED'
    where e.kind = 'purchase' and e.order_id is not null and ${inRange(r)}
    order by e.order_id, e.occurred_at`;
}

export class AnalyticsReportsService {
  /** Headline numbers, the day-by-day line and the device split. */
  async overview(r: Range) {
    const shopOrders = r.channelId ? sql`and o.sales_channel_id = ${r.channelId}` : sql`and o.sales_channel_id is not null`;
    const [[t], daily, devices, [orders]] = await Promise.all([
      rows<Record<string, unknown>>(sql`
        select count(distinct (e.visitor, (e.occurred_at at time zone ${TZ})::date)) as visitors,
               count(*) filter (where e.kind = 'page_view') as page_views,
               count(*) filter (where e.kind = 'product_view') as product_views,
               count(*) filter (where e.kind = 'add_to_cart') as add_to_carts
        from web_events e where ${inRange(r)}`),
      rows<Record<string, unknown>>(sql`
        select to_char((e.occurred_at at time zone ${TZ})::date, 'YYYY-MM-DD') as day,
               count(distinct e.visitor) as visitors,
               count(*) filter (where e.kind = 'page_view') as page_views,
               count(*) filter (where e.kind = 'add_to_cart') as add_to_carts,
               count(distinct e.order_id) filter (where e.kind = 'purchase') as orders
        from web_events e where ${inRange(r)} group by 1 order by 1`),
      rows<Record<string, unknown>>(sql`
        select e.device, count(distinct (e.visitor, (e.occurred_at at time zone ${TZ})::date)) as visitors
        from web_events e where ${inRange(r)} group by 1 order by 2 desc`),
      // Every order the shop took in the range, tracked or not, plus any order
      // a tracked visit in the range led to (an order not tagged with a shop).
      rows<Record<string, unknown>>(sql`
        with ids as (
          select o.id from customer_orders o
          where o.status <> 'CANCELLED' and o.order_date between ${r.from}::date and ${r.to}::date ${shopOrders}
          union
          select vo.order_id from (${visitOrders(r)}) vo
        )
        select count(*) as orders, coalesce(sum(o.order_total), 0) as sales
        from ids join customer_orders o on o.id = ids.id`),
    ]);
    const visitors = num(t?.visitors);
    const shopOrderCount = num(orders?.orders);
    return {
      range: r,
      visitors,
      pageViews: num(t?.page_views),
      productViews: num(t?.product_views),
      addToCarts: num(t?.add_to_carts),
      orders: shopOrderCount,
      salesExVat: money(orders?.sales),
      conversionRate: visitors ? shopOrderCount / visitors : 0,
      daily: daily.map((d) => ({ day: String(d.day), visitors: num(d.visitors), pageViews: num(d.page_views), addToCarts: num(d.add_to_carts), orders: num(d.orders) })),
      devices: devices.map((d) => ({ device: String(d.device), visitors: num(d.visitors) })),
    };
  }

  /** The most viewed pages. */
  async pages(r: Range, limit = 50) {
    const list = await rows<Record<string, unknown>>(sql`
      select e.path, count(*) as views, count(distinct (e.visitor, (e.occurred_at at time zone ${TZ})::date)) as visitors
      from web_events e where e.kind = 'page_view' and ${inRange(r)}
      group by 1 order by 2 desc, 1 limit ${limit}`);
    return list.map((p) => ({ path: String(p.path), views: num(p.views), visitors: num(p.visitors) }));
  }

  /** Products: viewed, added to the basket, ordered (from tracked visits), sales. */
  async products(r: Range, opts: { limit?: number; campaignId?: string; productIds?: string[] } = {}) {
    const campaign = opts.campaignId ? sql`and e.email_campaign_id = ${opts.campaignId}` : sql``;
    const ids = opts.productIds?.length ? opts.productIds : null;
    const only = ids ? sql`and p.id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})` : sql``;
    const list = await rows<Record<string, unknown>>(sql`
      with ev as (
        select e.product_id, e.kind, e.visitor, (e.occurred_at at time zone ${TZ})::date as day
        from web_events e where e.product_id is not null and e.kind in ('product_view', 'add_to_cart') and ${inRange(r)} ${campaign}
      ),
      seen as (
        select product_id,
               count(*) filter (where kind = 'product_view') as views,
               count(distinct (visitor, day)) filter (where kind = 'product_view') as viewers,
               count(*) filter (where kind = 'add_to_cart') as add_to_carts
        from ev group by 1
      ),
      ordered as (
        select l.product_id, count(distinct l.order_id) as orders, sum(l.quantity) as units, sum(l.line_total) as sales
        from (${visitOrders(r)}) vo join order_lines l on l.order_id = vo.order_id
        where true ${opts.campaignId ? sql`and vo.email_campaign_id = ${opts.campaignId}` : sql``}
        group by 1
      )
      select p.id, p.name, p.colour, g.slug as group_slug,
             coalesce(s.views, 0) as views, coalesce(s.viewers, 0) as viewers, coalesce(s.add_to_carts, 0) as add_to_carts,
             coalesce(o.orders, 0) as orders, coalesce(o.units, 0) as units, coalesce(o.sales, 0) as sales
      from products p
      left join product_groups g on g.id = p.group_id
      left join seen s on s.product_id = p.id
      left join ordered o on o.product_id = p.id
      where (s.product_id is not null or o.product_id is not null ${ids ? sql`or true` : sql``}) ${only}
      order by coalesce(s.views, 0) + 10 * coalesce(o.orders, 0) desc, p.name
      limit ${opts.limit ?? 100}`);
    return list.map((p) => ({
      productId: String(p.id),
      name: String(p.name),
      colour: (p.colour as string | null) ?? null,
      groupSlug: (p.group_slug as string | null) ?? null,
      views: num(p.views),
      viewers: num(p.viewers),
      addToCarts: num(p.add_to_carts),
      orders: num(p.orders),
      units: num(p.units),
      salesExVat: money(p.sales),
    }));
  }

  /** Where visits came from: by source, the top other sites, and email campaigns. */
  async sources(r: Range) {
    const [bySource, referrers, campaigns] = await Promise.all([
      rows<Record<string, unknown>>(sql`
        with v as (
          select e.source, count(distinct (e.visitor, (e.occurred_at at time zone ${TZ})::date)) as visitors,
                 count(*) filter (where e.kind = 'add_to_cart') as add_to_carts
          from web_events e where ${inRange(r)} group by 1
        ),
        o as (
          select vo.source, count(*) as orders, sum(co.order_total) as sales
          from (${visitOrders(r)}) vo join customer_orders co on co.id = vo.order_id group by 1
        )
        select v.source, v.visitors, v.add_to_carts, coalesce(o.orders, 0) as orders, coalesce(o.sales, 0) as sales
        from v left join o on o.source = v.source order by v.visitors desc`),
      rows<Record<string, unknown>>(sql`
        select e.referrer_host as host, count(distinct (e.visitor, (e.occurred_at at time zone ${TZ})::date)) as visitors
        from web_events e where e.referrer_host is not null and ${inRange(r)}
        group by 1 order by 2 desc limit 20`),
      rows<Record<string, unknown>>(sql`
        with v as (
          select e.email_campaign_id as id, count(distinct (e.visitor, (e.occurred_at at time zone ${TZ})::date)) as visitors,
                 count(*) filter (where e.kind = 'product_view') as product_views,
                 count(*) filter (where e.kind = 'add_to_cart') as add_to_carts
          from web_events e where e.email_campaign_id is not null and ${inRange(r)} group by 1
        ),
        o as (
          select vo.email_campaign_id as id, count(*) as orders, sum(co.order_total) as sales
          from (${visitOrders(r)}) vo join customer_orders co on co.id = vo.order_id
          where vo.email_campaign_id is not null group by 1
        )
        select c.id, c.name, v.visitors, v.product_views, v.add_to_carts, coalesce(o.orders, 0) as orders, coalesce(o.sales, 0) as sales
        from v join email_campaigns c on c.id = v.id left join o on o.id = v.id
        order by v.visitors desc limit 25`),
    ]);
    return {
      bySource: bySource.map((s) => ({ source: String(s.source), visitors: num(s.visitors), addToCarts: num(s.add_to_carts), orders: num(s.orders), salesExVat: money(s.sales) })),
      referrers: referrers.map((x) => ({ host: String(x.host), visitors: num(x.visitors) })),
      campaigns: campaigns.map((c) => ({ campaignId: String(c.id), name: String(c.name), visitors: num(c.visitors), productViews: num(c.product_views), addToCarts: num(c.add_to_carts), orders: num(c.orders), salesExVat: money(c.sales) })),
    };
  }

  /**
   * One email campaign, end to end: sent → delivered → clicked → visited →
   * viewed products → added to basket → ordered → sales, and the same by
   * product. Products the email featured are listed even when nobody looked.
   * The range runs from the campaign's first send to today.
   */
  async campaign(campaignId: string, now = new Date()) {
    const [c] = await rows<Record<string, unknown>>(sql`
      select c.id, c.name, c.content, c.variant_of,
             to_char(coalesce(min(s.sent_at), c.scheduled_at, c.created_at) at time zone ${TZ}, 'YYYY-MM-DD') as from_day
      from email_campaigns c left join email_sends s on s.campaign_id = c.id and s.kind <> 'test'
      where c.id = ${campaignId} group by c.id`);
    if (!c) return null;
    const range: Range = { from: String(c.from_day), to: lastDays(1, now).to, channelId: null };
    const [[mail], [visits], [orders]] = await Promise.all([
      rows<Record<string, unknown>>(sql`
        select count(*) filter (where s.sent_at is not null) as sent,
               count(*) filter (where s.delivered_at is not null) as delivered,
               count(*) filter (where s.first_click_at is not null) as clicked
        from email_sends s where s.campaign_id = ${campaignId} and s.kind <> 'test'`),
      rows<Record<string, unknown>>(sql`
        select count(distinct (e.visitor, (e.occurred_at at time zone ${TZ})::date)) as visitors,
               count(distinct (e.visitor, (e.occurred_at at time zone ${TZ})::date)) filter (where e.kind = 'product_view') as product_viewers,
               count(*) filter (where e.kind = 'product_view') as product_views,
               count(distinct (e.visitor, (e.occurred_at at time zone ${TZ})::date)) filter (where e.kind = 'add_to_cart') as basket_visitors,
               count(*) filter (where e.kind = 'add_to_cart') as add_to_carts
        from web_events e where e.email_campaign_id = ${campaignId} and ${inRange(range)}`),
      rows<Record<string, unknown>>(sql`
        select count(*) as orders, coalesce(sum(co.order_total), 0) as sales
        from (${visitOrders(range)}) vo join customer_orders co on co.id = vo.order_id
        where vo.email_campaign_id = ${campaignId}`),
    ]);
    const featured = featuredProductIds(c.content);
    const products = await this.products(range, { campaignId, limit: 50 });
    const missing = featured.filter((id) => !products.some((p) => p.productId === id));
    const extra = missing.length ? await this.products(range, { campaignId, productIds: missing, limit: missing.length }) : [];
    const all = [...products, ...extra].map((p) => ({ ...p, featured: featured.includes(p.productId) }));
    all.sort((a, b) => Number(b.featured) - Number(a.featured) || b.views + 10 * b.orders - (a.views + 10 * a.orders));
    return {
      campaignId,
      name: String(c.name),
      range,
      funnel: {
        sent: num(mail?.sent),
        delivered: num(mail?.delivered),
        clicked: num(mail?.clicked),
        visitors: num(visits?.visitors),
        productViewers: num(visits?.product_viewers),
        productViews: num(visits?.product_views),
        basketVisitors: num(visits?.basket_visitors),
        addToCarts: num(visits?.add_to_carts),
        orders: num(orders?.orders),
        salesExVat: money(orders?.sales),
      },
      products: all,
    };
  }
}

/** Product ids a campaign's blocks show (ProductGrid cards and similar). */
export function featuredProductIds(content: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'productId' && typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)) out.add(x.toLowerCase());
        else walk(x);
      }
    }
  };
  walk(content);
  return [...out];
}
