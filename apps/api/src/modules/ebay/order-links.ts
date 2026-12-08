/**
 * Finding our order for an eBay order id. Section 7 adds ebay_order_links;
 * until then (and for orders imported by the old connector) the order's
 * third_party_order_id with source channel EBAY is the link.
 */
import { and, eq } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { customerOrders, orderNotes } from '../../db/schema/index.js';

export async function findOrderIdForEbayOrder(ebayOrderId: string): Promise<string | null> {
  const db = getDb();
  const [row] = await db
    .select({ id: customerOrders.id })
    .from(customerOrders)
    .where(and(eq(customerOrders.thirdPartyOrderId, ebayOrderId), eq(customerOrders.sourceChannel, 'EBAY')))
    .limit(1);
  return row?.id ?? null;
}

export async function addOrderNote(orderId: string, note: string): Promise<void> {
  await getDb().insert(orderNotes).values({ orderId, note });
}

/** Every `orderId` value anywhere in an eBay payload. */
export function orderIdsIn(payload: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 10 || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'orderId' && typeof val === 'string' && val) out.add(val);
      else walk(val, depth + 1);
    }
  };
  walk(payload, 0);
  return [...out];
}
