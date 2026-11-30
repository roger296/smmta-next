/**
 * What a shop sells, for the products a shop's email shows (docs/messaging/
 * SPEC.md 5.2, 5.3). The same rule the storefront uses
 * (CatalogueService.offeredOnChannel): a product is offered on a channel when
 * it has a product_channels row for that channel with is_offered, or no
 * product_channels rows at all (the back-compat "everywhere" default).
 */
import { and, inArray, sql, type SQL } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { productChannels, products } from '../../db/schema/index.js';

/** A condition over `products` for "offered on this sales channel". */
export function offeredOnChannelSql(channelId: string): SQL {
  return sql`(
    exists (
      select 1 from ${productChannels}
      where ${productChannels.productId} = ${products.id}
        and ${productChannels.channelId} = ${channelId}
        and ${productChannels.isOffered}
        and ${productChannels.deletedAt} is null
    )
    or not exists (
      select 1 from ${productChannels}
      where ${productChannels.productId} = ${products.id}
        and ${productChannels.deletedAt} is null
    )
  )`;
}

/** The ids among `productIds` offered on the channel (all of them when no channel). */
export async function offeredOn(productIds: string[], channelId: string | null | undefined): Promise<Set<string>> {
  if (!channelId || productIds.length === 0) return new Set(productIds);
  const out = new Set<string>();
  for (let i = 0; i < productIds.length; i += 5000) {
    const rows = await getDb()
      .select({ id: products.id })
      .from(products)
      .where(and(inArray(products.id, productIds.slice(i, i + 5000)), offeredOnChannelSql(channelId)));
    for (const r of rows) out.add(r.id);
  }
  return out;
}
