/**
 * Store Analytics nightly upkeep (docs/ANALYTICS.md), worker job
 * `analytics-nightly` at 01:30 UK time:
 *
 *  1. Daily totals for yesterday (and any earlier day still missing, up to a
 *     week back) into web_daily_stats: one shop-wide row per shop (product
 *     id all zeros) and one per product viewed, added or ordered.
 *  2. Salts older than yesterday deleted, so old visitor ids can't be re-made.
 *  3. Detailed events older than 13 months deleted; the daily totals stay.
 *
 * Re-running a day replaces its totals, so the job is safe to run twice.
 */
import { sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { dropOldSalts } from './collect.service.js';
import { lastDays } from './reports.service.js';

const TZ = 'Europe/London';
export const ALL_PRODUCTS = '00000000-0000-0000-0000-000000000000';
/** A shop key with no channel is filed under the all-zero shop id. */
export const NO_SHOP = '00000000-0000-0000-0000-000000000000';
export const KEEP_MONTHS = 13;

/** Write (or rewrite) one UK day's totals. Returns the rows written. */
export async function rollUpDay(day: string): Promise<number> {
  const db = getDb();
  return db.transaction(async (tx) => {
    await tx.execute(sql`delete from web_daily_stats where day = ${day}::date`);
    const res = await tx.execute(sql`
      with e as (
        select coalesce(channel_id, ${NO_SHOP}::uuid) as channel_id, product_id, kind, visitor, order_id
        from web_events
        where occurred_at >= (${day}::date)::timestamp at time zone ${TZ}
          and occurred_at < ((${day}::date + 1)::timestamp at time zone ${TZ})
      ),
      shop as (
        select channel_id, ${ALL_PRODUCTS}::uuid as product_id,
               count(distinct visitor) as visitors,
               count(*) filter (where kind = 'page_view') as page_views,
               count(*) filter (where kind = 'product_view') as product_views,
               count(*) filter (where kind = 'add_to_cart') as add_to_carts,
               count(distinct order_id) filter (where kind = 'purchase') as purchases
        from e group by channel_id
      ),
      ordered as (
        select distinct e.channel_id, l.product_id, e.order_id
        from e join order_lines l on l.order_id = e.order_id
        where e.kind = 'purchase'
      ),
      prod as (
        select x.channel_id, x.product_id,
               count(distinct x.visitor) filter (where x.kind = 'product_view') as visitors,
               0 as page_views,
               count(*) filter (where x.kind = 'product_view') as product_views,
               count(*) filter (where x.kind = 'add_to_cart') as add_to_carts,
               coalesce((select count(*) from ordered o where o.channel_id = x.channel_id and o.product_id = x.product_id), 0) as purchases
        from (
          select channel_id, product_id, kind, visitor from e where product_id is not null and kind in ('product_view', 'add_to_cart')
          union all
          select channel_id, product_id, 'ordered', null from ordered
        ) x
        group by x.channel_id, x.product_id
      )
      insert into web_daily_stats (day, channel_id, product_id, visitors, page_views, product_views, add_to_carts, purchases)
      select ${day}::date, channel_id, product_id, visitors, page_views, product_views, add_to_carts, purchases from shop
      union all
      select ${day}::date, channel_id, product_id, visitors, page_views, product_views, add_to_carts, purchases from prod`);
    return res.rowCount ?? 0;
  });
}

/** Delete detailed events older than KEEP_MONTHS. Returns how many went. */
export async function pruneEvents(now = new Date()): Promise<number> {
  const res = await getDb().execute(sql`delete from web_events where occurred_at < ${now.toISOString()}::timestamptz - make_interval(months => ${KEEP_MONTHS})`);
  return res.rowCount ?? 0;
}

export async function runNightly(now = new Date()): Promise<{ days: string[]; rows: number; salts: number; pruned: number }> {
  // Yesterday, plus any of the six days before it with events but no totals
  // (the worker was down, say).
  const yesterday = lastDays(2, now).from;
  const weekAgo = lastDays(8, now).from;
  const missing = (
    await getDb().execute(sql`
      select to_char(d, 'YYYY-MM-DD') as day from generate_series(${weekAgo}::date, ${yesterday}::date - 1, interval '1 day') d
      where not exists (select 1 from web_daily_stats s where s.day = d::date)
        and exists (select 1 from web_events e where e.occurred_at >= d::timestamp at time zone ${TZ} and e.occurred_at < (d + interval '1 day')::timestamp at time zone ${TZ})`)
  ).rows.map((r) => String((r as { day: string }).day));
  const days = [...missing, yesterday];
  let rows = 0;
  for (const day of days) rows += await rollUpDay(day);
  const salts = await dropOldSalts(now);
  const pruned = await pruneEvents(now);
  return { days, rows, salts, pruned };
}
