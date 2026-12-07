/**
 * Channel-keyed listing tables any marketplace could reuse (docs/ebay/SPEC.md
 * § Data model): delivery costs now; listing scope, rules and group-level
 * modes from section 4. Everything is keyed by channel, so a second eBay site
 * (or another marketplace) needs no schema change.
 */
import { boolean, decimal, index, integer, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { pk, companyId, auditTimestamps } from './common.js';
import { channels } from './channels.js';
import { suppliers } from './purchasing.js';
import { productGroups, products } from './products.js';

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

/**
 * What may be listed on a channel (docs/ebay/SPEC.md § Listing scope). Nothing
 * is listed until an include entry covers it. Levels, most specific first:
 * product, group, brand, category, supplier, store, everything; at one level
 * an exclusion beats an inclusion. `ref_id` is the id at that level (the
 * brand's name for `brand`, empty for `everything`).
 */
export const channelListingScopes = pgTable(
  'channel_listing_scopes',
  {
    id: pk(),
    companyId: companyId(),
    channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
    level: varchar('level', { length: 20 }).notNull(),
    refId: varchar('ref_id', { length: 200 }).notNull().default(''),
    /** include or exclude */
    action: varchar('action', { length: 10 }).notNull(),
    note: text('note'),
    isActive: boolean('is_active').notNull().default(true),
    ...auditTimestamps,
  },
  (t) => ({
    channelListingScopesChannelIdx: index('channel_listing_scopes_channel_idx').on(t.channelId),
  }),
);

/**
 * When an in-scope product is listed (docs/ebay/SPEC.md § Listing rules). A
 * product passes when ANY active rule passes. Thresholds are "over": free
 * stock must exceed `min_free_stock`; the price must be under `max_price`
 * and at least `min_price`. The narrowing columns restrict a rule to one
 * store, supplier, category or brand.
 */
export const channelListingRules = pgTable(
  'channel_listing_rules',
  {
    id: pk(),
    companyId: companyId(),
    channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 120 }).notNull(),
    /** warehouse or supplier */
    source: varchar('source', { length: 20 }).notNull(),
    minFreeStock: integer('min_free_stock').notNull().default(0),
    maxPrice: decimal('max_price', { precision: 10, scale: 2 }),
    minPrice: decimal('min_price', { precision: 10, scale: 2 }),
    maxSnapshotAgeHours: decimal('max_snapshot_age_hours', { precision: 8, scale: 2 }),
    storeChannelId: uuid('store_channel_id').references(() => channels.id, { onDelete: 'set null' }),
    supplierId: uuid('supplier_id').references(() => suppliers.id, { onDelete: 'set null' }),
    categoryId: uuid('category_id'),
    brand: varchar('brand', { length: 120 }),
    isActive: boolean('is_active').notNull().default(true),
    /** Stable key for seeded rules (warehouse-default, dropship-default), so seeding is idempotent. */
    seedKey: varchar('seed_key', { length: 40 }),
    ...auditTimestamps,
  },
  (t) => ({
    channelListingRulesChannelIdx: index('channel_listing_rules_channel_idx').on(t.channelId),
    channelListingRulesSeedUnq: uniqueIndex('channel_listing_rules_seed_unq').on(t.channelId, t.seedKey),
  }),
);

/** Group-level listing mode on a channel: auto, always or never. */
export const productGroupChannels = pgTable(
  'product_group_channels',
  {
    id: pk(),
    groupId: uuid('group_id').notNull().references(() => productGroups.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
    listingMode: varchar('listing_mode', { length: 10 }).notNull().default('auto'),
    ...auditTimestamps,
  },
  (t) => ({
    productGroupChannelsUnq: uniqueIndex('product_group_channels_group_channel_unq').on(t.groupId, t.channelId),
  }),
);

/**
 * Product-level listing settings on a marketplace channel: mode, quantity cap
 * and stock buffer. SPEC § Data model puts these on `product_channels`, but a
 * row there for a marketplace changes what the storefronts offer (a product
 * whose only rows are for other channels is not offered on a shop), so they
 * live here instead (runbook D4). Absent row = auto, channel defaults.
 */
export const productListingSettings = pgTable(
  'product_listing_settings',
  {
    id: pk(),
    productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
    /** auto, always or never; null = follow the group, else auto. */
    listingMode: varchar('listing_mode', { length: 10 }),
    quantityCap: integer('quantity_cap'),
    stockBuffer: integer('stock_buffer'),
    ...auditTimestamps,
  },
  (t) => ({
    productListingSettingsUnq: uniqueIndex('product_listing_settings_product_channel_unq').on(t.productId, t.channelId),
  }),
);
