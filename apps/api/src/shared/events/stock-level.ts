/**
 * `stock.level_changed`: emitted inside the transaction that changed stock
 * (or, where the change has no transaction of its own, straight after it),
 * carrying only product ids and a reason.
 *
 * Only products another channel currently lists (a live eBay listing item)
 * are named, and with none the event is not written at all: a deployment or
 * product with nothing on eBay pays one indexed existence check per change and
 * adds nothing to the outbox. No stock figure is computed here.
 */
import { sql } from 'drizzle-orm';
import { emitDomainEvent, type DbTx } from './emit.js';

export async function emitStockLevelChanged(tx: DbTx, productIds: Iterable<string>, reason: string): Promise<void> {
  const ids = [...new Set(productIds)].filter(Boolean);
  if (ids.length === 0) return;
  const idArray = sql`ARRAY[${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}]`;
  const res = await tx.execute(sql`
    SELECT DISTINCT product_id::text AS id FROM ebay_listing_items
    WHERE product_id = ANY(${idArray}) AND state = 'active'
  `);
  const listed = (res.rows as Array<{ id: string }>).map((r) => r.id);
  if (listed.length === 0) return;
  await emitDomainEvent(tx, {
    eventType: 'stock.level_changed',
    aggregateType: 'stock',
    aggregateId: listed.length === 1 ? listed[0] : undefined,
    payload: { productIds: listed, reason },
  });
}
