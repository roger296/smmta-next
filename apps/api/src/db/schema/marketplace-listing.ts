/**
 * Channel-keyed listing tables any marketplace could reuse (docs/ebay/SPEC.md
 * § Data model): delivery costs now; listing scope, rules and group-level
 * modes from section 4. Everything is keyed by channel, so a second eBay site
 * (or another marketplace) needs no schema change.
 */
import { decimal, index, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { pk, companyId, auditTimestamps } from './common.js';
import { channels } from './channels.js';
import { suppliers } from './purchasing.js';

/**
 * The Delivery costs page. `weight_band` rows: warehouse stock, by weight up to
 * `max_weight_kg`. `supplier` rows: drop-ship, one cost per order per
 * supplier. Each row maps to one marketplace postage policy, whose id is kept
 * in `fulfilment_policy_id`; `policy_hash` is what was last pushed, so an
 * unchanged row makes no call. Amounts include VAT and carry their currency.
 */
export const channelDeliveryCosts = pgTable(
  'channel_delivery_costs',
  {
    id: pk(),
    companyId: companyId(),
    channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
    /** ISO country code the cost applies to (the site's home country today). */
    destination: varchar('destination', { length: 3 }).notNull(),
    currency: varchar('currency', { length: 3 }).notNull(),
    /** weight_band or supplier */
    kind: varchar('kind', { length: 20 }).notNull(),
    supplierId: uuid('supplier_id').references(() => suppliers.id, { onDelete: 'cascade' }),
    maxWeightKg: decimal('max_weight_kg', { precision: 10, scale: 3 }),
    cost: decimal('cost', { precision: 10, scale: 2 }).notNull(),
    additionalItemCost: decimal('additional_item_cost', { precision: 10, scale: 2 }),
    fulfilmentPolicyId: varchar('fulfilment_policy_id', { length: 100 }),
    policyHash: varchar('policy_hash', { length: 64 }),
    policyPushedAt: timestamp('policy_pushed_at', { withTimezone: true }),
    lastError: text('last_error'),
    ...auditTimestamps,
  },
  (t) => ({
    channelDeliveryCostsChannelIdx: index('channel_delivery_costs_channel_idx').on(t.channelId, t.destination),
    channelDeliveryCostsSupplierUnq: uniqueIndex('channel_delivery_costs_supplier_unq')
      .on(t.channelId, t.destination, t.supplierId)
      .where(sql`kind = 'supplier' AND deleted_at IS NULL`),
    channelDeliveryCostsBandUnq: uniqueIndex('channel_delivery_costs_band_unq')
      .on(t.channelId, t.destination, t.maxWeightKg)
      .where(sql`kind = 'weight_band' AND deleted_at IS NULL`),
  }),
);
