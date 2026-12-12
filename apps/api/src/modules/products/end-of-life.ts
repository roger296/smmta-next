/**
 * End of life (CLAUDE.md "End of life").
 *
 * A product flagged end_of_life is one we will not buy again. It stays on
 * sale until every unit is gone: none left in our warehouse and none at any
 * supplier. Then the daily `end-of-life-check` hides it from the shops
 * (is_published = false, retired_at set). A range whose every variant has
 * been hidden this way is hidden too.
 *
 * Stock coming back (a return, a goods-in, a supplier restocking) brings the
 * product back: at once when stock is booked in, and at the next daily check
 * for every other way stock reappears. Only what this module hid is ever
 * brought back (retired_at), so a product a person unpublished stays hidden.
 * Nothing is ever deleted.
 *
 * "None left" is strict: a supplier figure we don't know (never polled, or
 * the last poll failed) counts as stock, so an outage never hides a line.
 * A supplier that no longer lists the SKU (sku_not_found) counts as none.
 */
import { and, inArray, isNotNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { productGroups, products } from '../../db/schema/index.js';
import type { DbTx } from '../../shared/events/emit.js';

type Exec = Pick<DbTx, 'execute' | 'update'>;

/** Units of ours that could still be sold: on the shelf, in a basket, on the way. */
const OWN_STOCK = sql`exists (
  select 1 from stock_items si
  where si.product_id = p.id and si.deleted_at is null
    and si.status in ('IN_STOCK', 'RESERVED', 'IN_TRANSIT'))`;

/** A supplier with some, or a supplier whose figure we don't know. */
const SUPPLIER_STOCK_OR_UNKNOWN = sql`exists (
  select 1 from supplier_products sp
  where sp.product_id = p.id and sp.deleted_at is null and sp.is_active
    and (sp.last_known_stock > 0
         or (sp.last_known_stock is null and coalesce(sp.last_poll_error, '') <> 'sku_not_found')))`;

/** A supplier that definitely has some. */
const SUPPLIER_STOCK = sql`exists (
  select 1 from supplier_products sp
  where sp.product_id = p.id and sp.deleted_at is null and sp.is_active
    and sp.last_known_stock > 0)`;

export interface EndOfLifeResult {
  retired: number;
  revived: number;
  rangesRetired: number;
  rangesRevived: number;
}

/** Hide sold-out end-of-life products; bring back retired ones that have stock again. */
export async function runEndOfLifeCheck(now: Date = new Date()): Promise<EndOfLifeResult> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const retired = await tx.execute(sql`
      update products p set is_published = false, retired_at = ${now}, updated_at = ${now}
      where p.end_of_life and p.is_published and p.retired_at is null and p.deleted_at is null
        and not ${OWN_STOCK} and not ${SUPPLIER_STOCK_OR_UNKNOWN}`);

    // Back on sale: stock returned, or a person took the flag off.
    const revived = await tx.execute(sql`
      update products p set is_published = true, retired_at = null, updated_at = ${now}
      where p.retired_at is not null and p.deleted_at is null
        and (not p.end_of_life or ${OWN_STOCK} or ${SUPPLIER_STOCK})`);

    const ranges = await syncRanges(tx, now);
    return {
      retired: retired.rowCount ?? 0,
      revived: revived.rowCount ?? 0,
      ...ranges,
    };
  });
}

/**
 * Hide a range once every variant left is one we retired; show it again when
 * one comes back. Ranges a person unpublished are never touched.
 */
async function syncRanges(tx: Exec, now: Date): Promise<{ rangesRetired: number; rangesRevived: number }> {
  const hidden = await tx.execute(sql`
    update product_groups g set is_published = false, retired_at = ${now}, updated_at = ${now}
    where g.is_published and g.retired_at is null and g.deleted_at is null
      and exists (select 1 from products p where p.group_id = g.id and p.deleted_at is null and p.retired_at is not null)
      and not exists (select 1 from products p where p.group_id = g.id and p.deleted_at is null and p.is_published)`);
  const shown = await tx.execute(sql`
    update product_groups g set is_published = true, retired_at = null, updated_at = ${now}
    where g.retired_at is not null and g.deleted_at is null
      and exists (select 1 from products p where p.group_id = g.id and p.deleted_at is null and p.is_published)`);
  return { rangesRetired: hidden.rowCount ?? 0, rangesRevived: shown.rowCount ?? 0 };
}

/**
 * Stock has just been booked in for these products: bring back any the
 * end-of-life check had hidden, and their ranges. Call inside the booking's
 * transaction; a no-op for products that were never retired.
 */
export async function reviveRetired(tx: Exec, productIds: string[], now: Date = new Date()): Promise<number> {
  const ids = [...new Set(productIds)].filter(Boolean);
  if (ids.length === 0) return 0;
  const back = await tx
    .update(products)
    .set({ isPublished: true, retiredAt: null, updatedAt: now })
    .where(and(inArray(products.id, ids), isNotNull(products.retiredAt)))
    .returning({ groupId: products.groupId });
  const groupIds = [...new Set(back.map((r) => r.groupId).filter((g): g is string => !!g))];
  if (groupIds.length > 0) {
    await tx
      .update(productGroups)
      .set({ isPublished: true, retiredAt: null, updatedAt: now })
      .where(and(inArray(productGroups.id, groupIds), isNotNull(productGroups.retiredAt)));
  }
  return back.length;
}

/**
 * Flag (or unflag) products as end of life. Unflagging leaves a retired
 * product for the daily check to bring back, which it does at once on the
 * next run (the flag is off), or call runEndOfLifeCheck straight after.
 */
export async function setEndOfLife(
  tx: Exec,
  productIds: string[],
  on: boolean,
  reason: 'manual' | 'supplier_discontinued',
  now: Date = new Date(),
): Promise<number> {
  const ids = [...new Set(productIds)].filter(Boolean);
  if (ids.length === 0) return 0;
  const res = on
    ? await tx
        .update(products)
        .set({ endOfLife: true, endOfLifeReason: reason, endOfLifeAt: now, updatedAt: now })
        .where(and(inArray(products.id, ids), sql`not ${products.endOfLife}`))
        .returning({ id: products.id })
    : await tx
        .update(products)
        .set({ endOfLife: false, endOfLifeReason: null, endOfLifeAt: null, updatedAt: now })
        .where(and(inArray(products.id, ids), sql`${products.endOfLife}`))
        .returning({ id: products.id });
  return res.length;
}
