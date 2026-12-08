/**
 * eBay integration tables (docs/ebay/SPEC.md § Data model). Everything here is
 * specific to eBay; the channel-keyed tables that any marketplace could reuse
 * (accounts, scope, rules, delivery costs) live beside `channels`.
 */
import { boolean, date, decimal, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { productGroups, products } from './products.js';
import { customerOrders } from './orders.js';
import { pk, companyId, auditTimestamps } from './common.js';
import { channelAccounts, channels } from './channels.js';
import { categories } from './reference.js';

/**
 * Every outbound eBay call: audit, idempotency and retry. Mirrors
 * `gl_posting_log`: the idempotency key is fixed per entity and operation, so
 * a retry after a timeout can never create a second listing or fulfilment.
 *
 * status:
 *  - in_progress: claimed by a caller; a stale claim is treated as ambiguous
 *  - succeeded:   done; the same key is never called again
 *  - failed:      eBay refused it or it could not be sent; safe to retry
 *  - ambiguous:   sent, outcome unknown (timeout); eBay's state must be read
 *                 back before any retry
 *  - dry_run:     EBAY_LISTING_MODE=dry-run: not sent, recorded only
 */
export const ebaySyncLog = pgTable(
  'ebay_sync_log',
  {
    id: pk(),
    companyId: companyId(),
    channelId: uuid('channel_id').references(() => channels.id, { onDelete: 'set null' }),
    accountId: uuid('account_id').references(() => channelAccounts.id, { onDelete: 'set null' }),
    /** Which eBay API: inventory, fulfillment, account, notification, taxonomy, metadata, media, cancellation, identity. */
    api: varchar('api', { length: 30 }).notNull(),
    entityType: varchar('entity_type', { length: 50 }).notNull(),
    entityId: varchar('entity_id', { length: 200 }).notNull(),
    operation: varchar('operation', { length: 80 }).notNull(),
    idempotencyKey: varchar('idempotency_key', { length: 300 }).notNull(),
    status: varchar('status', { length: 20 }).notNull().default('in_progress'),
    attempts: integer('attempts').notNull().default(0),
    httpStatus: integer('http_status'),
    error: text('error'),
    /** Redacted: no token, secret or buyer detail. */
    requestExcerpt: jsonb('request_excerpt'),
    responseExcerpt: jsonb('response_excerpt'),
    /** What the caller needs back when a succeeded key is asked for again (an offer id, a listing id). */
    result: jsonb('result'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    ...auditTimestamps,
  },
  (t) => ({
    ebaySyncLogKeyUnq: uniqueIndex('ebay_sync_log_key_unq').on(t.idempotencyKey),
    ebaySyncLogEntityIdx: index('ebay_sync_log_entity_idx').on(t.entityType, t.entityId),
    ebaySyncLogCreatedIdx: index('ebay_sync_log_created_idx').on(t.createdAt),
  }),
);

/**
 * The `state` values handed to eBay's consent page. Each is single-use: the
 * callback refuses a state that is unknown, expired or already used.
 */
export const ebayOauthStates = pgTable('ebay_oauth_states', {
  nonce: varchar('nonce', { length: 64 }).primaryKey(),
  channelId: uuid('channel_id').references(() => channels.id, { onDelete: 'cascade' }),
  environment: varchar('environment', { length: 20 }).notNull(),
  requestedBy: varchar('requested_by', { length: 200 }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Things a person needs to know about (docs/ebay/SPEC.md § Alerts). One row per
 * cause: raising the same cause again bumps `count` and `last_raised_at`
 * instead of adding a row, so a retrying job never floods the inbox. Section 10
 * sends unsent rows to EBAY_ALERT_EMAIL; a resolved cause can be raised again.
 */
export const ebayAlerts = pgTable(
  'ebay_alerts',
  {
    id: pk(),
    companyId: companyId(),
    channelId: uuid('channel_id').references(() => channels.id, { onDelete: 'set null' }),
    /** e.g. token_expiring, authorisation_revoked, order_import_failed. */
    kind: varchar('kind', { length: 60 }).notNull(),
    /** Identifies the cause, e.g. `order_import_failed:<ebay order id>`. Unique while open. */
    causeKey: varchar('cause_key', { length: 300 }).notNull(),
    /** info, warning or urgent. */
    severity: varchar('severity', { length: 10 }).notNull().default('warning'),
    message: text('message').notNull(),
    entityType: varchar('entity_type', { length: 50 }),
    entityId: varchar('entity_id', { length: 200 }),
    details: jsonb('details'),
    count: integer('count').notNull().default(1),
    lastRaisedAt: timestamp('last_raised_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    ...auditTimestamps,
  },
  (t) => ({
    ebayAlertsCauseIdx: index('ebay_alerts_cause_idx').on(t.causeKey),
    ebayAlertsOpenIdx: index('ebay_alerts_open_idx').on(t.resolvedAt, t.sentAt),
  }),
);

/**
 * The webhook inbox (docs/ebay/SPEC.md § Notifications). Every verified event
 * is stored once, keyed by eBay's notification id, before anything acts on
 * it; a duplicate delivery finds the row and does nothing.
 *
 * status: received (waiting), processed, unhandled (no handler yet; replayable),
 * held (its switch is off; replayable), failed (handler threw; retried), ignored.
 */
export const ebayNotifications = pgTable(
  'ebay_notifications',
  {
    id: pk(),
    companyId: companyId(),
    notificationId: varchar('notification_id', { length: 120 }).notNull(),
    topic: varchar('topic', { length: 80 }).notNull(),
    payload: jsonb('payload').notNull(),
    eventDate: timestamp('event_date', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    status: varchar('status', { length: 20 }).notNull().default('received'),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    ...auditTimestamps,
  },
  (t) => ({
    ebayNotificationsIdUnq: uniqueIndex('ebay_notifications_notification_id_unq').on(t.notificationId),
    ebayNotificationsTopicIdx: index('ebay_notifications_topic_status_idx').on(t.topic, t.status),
  }),
);

/**
 * Our category → an eBay site's category (docs/ebay/SPEC.md § Data model).
 * Mapped by a person (decision B17). The site's item specifics for the eBay
 * category are cached here with the time they were fetched; `default_aspects`
 * holds values that apply to every product in the category; `size_map` turns
 * our size values into the site's allowed ones.
 */
export const ebayCategoryMap = pgTable(
  'ebay_category_map',
  {
    id: pk(),
    companyId: companyId(),
    channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
    categoryId: uuid('category_id').notNull().references(() => categories.id, { onDelete: 'cascade' }),
    ebayCategoryId: varchar('ebay_category_id', { length: 30 }).notNull(),
    ebayCategoryName: varchar('ebay_category_name', { length: 300 }),
    /** eBay condition, e.g. NEW (decision B16). */
    condition: varchar('condition', { length: 40 }).notNull().default('NEW'),
    defaultAspects: jsonb('default_aspects').$type<Record<string, string[]>>().notNull().default({}),
    sizeMap: jsonb('size_map').$type<Record<string, string>>().notNull().default({}),
    /** The site's name for the size specific in this category (e.g. "Size"). */
    sizeAspectName: varchar('size_aspect_name', { length: 100 }),
    aspects: jsonb('aspects'),
    aspectsFetchedAt: timestamp('aspects_fetched_at', { withTimezone: true }),
    ...auditTimestamps,
  },
  (t) => ({
    ebayCategoryMapChannelCategoryUnq: uniqueIndex('ebay_category_map_channel_category_unq').on(t.channelId, t.categoryId),
  }),
);

/**
 * One row per eBay listing (docs/ebay/SPEC.md § Listing life cycle). `status`
 * is the life-cycle state (not_eligible, not_ready, queued, active,
 * out_of_stock, ended, error); `desired_state` is what the last evaluation
 * wants (listed or ended), which the publish job carries out.
 */
export const ebayListings = pgTable(
  'ebay_listings',
  {
    id: pk(),
    companyId: companyId(),
    channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
    /** single or group */
    kind: varchar('kind', { length: 10 }).notNull(),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
    groupId: uuid('group_id').references(() => productGroups.id, { onDelete: 'set null' }),
    /** For a group split by colour (section 5): which part; empty for one listing. */
    splitKey: varchar('split_key', { length: 100 }).notNull().default(''),
    inventoryItemGroupKey: varchar('inventory_item_group_key', { length: 100 }),
    ebayListingId: varchar('ebay_listing_id', { length: 40 }),
    status: varchar('status', { length: 20 }).notNull().default('not_eligible'),
    desiredState: varchar('desired_state', { length: 10 }).notNull().default('listed'),
    ebayCategoryId: varchar('ebay_category_id', { length: 30 }),
    deliveryCostId: uuid('delivery_cost_id'),
    contentHash: varchar('content_hash', { length: 64 }),
    publishedHash: varchar('published_hash', { length: 64 }),
    notReadyReasons: jsonb('not_ready_reasons').$type<string[]>().notNull().default([]),
    revisionsToday: integer('revisions_today').notNull().default(0),
    revisionsDay: date('revisions_day'),
    lastError: text('last_error'),
    errorCount: integer('error_count').notNull().default(0),
    outOfStockSince: timestamp('out_of_stock_since', { withTimezone: true }),
    endReason: varchar('end_reason', { length: 60 }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true }),
    lastPublishedAt: timestamp('last_published_at', { withTimezone: true }),
    ...auditTimestamps,
  },
  (t) => ({
    ebayListingsSingleUnq: uniqueIndex('ebay_listings_single_unq').on(t.channelId, t.productId).where(sql`kind = 'single' AND deleted_at IS NULL`),
    ebayListingsGroupUnq: uniqueIndex('ebay_listings_group_unq').on(t.channelId, t.groupId, t.splitKey).where(sql`kind = 'group' AND deleted_at IS NULL`),
    ebayListingsStatusIdx: index('ebay_listings_status_idx').on(t.channelId, t.status),
  }),
);

/**
 * One row per SKU on a listing. Also the ONLY map from an eBay SKU back to a
 * product: order import finds the product here, never by matching a stock
 * code (SPEC § Other eBay sites, item 3). A SKU belongs to one live listing.
 */
export const ebayListingItems = pgTable(
  'ebay_listing_items',
  {
    id: pk(),
    listingId: uuid('listing_id').notNull().references(() => ebayListings.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
    productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
    sku: varchar('sku', { length: 60 }).notNull(),
    offerId: varchar('offer_id', { length: 40 }),
    lastPushedQty: integer('last_pushed_qty'),
    lastPushedPrice: decimal('last_pushed_price', { precision: 10, scale: 2 }),
    currency: varchar('currency', { length: 3 }).notNull(),
    lastPushedAt: timestamp('last_pushed_at', { withTimezone: true }),
    /** Set when stock may have fallen; the next push pass clears it. Merges bursts into one pass. */
    pushRequestedAt: timestamp('push_requested_at', { withTimezone: true }),
    /** pending, active, removed */
    state: varchar('state', { length: 12 }).notNull().default('pending'),
    ...auditTimestamps,
  },
  (t) => ({
    ebayListingItemsSkuUnq: uniqueIndex('ebay_listing_items_channel_sku_unq').on(t.channelId, t.sku).where(sql`state <> 'removed'`),
    ebayListingItemsProductUnq: uniqueIndex('ebay_listing_items_channel_product_unq').on(t.channelId, t.productId).where(sql`state <> 'removed'`),
    ebayListingItemsListingIdx: index('ebay_listing_items_listing_idx').on(t.listingId),
    ebayListingItemsPushIdx: index('ebay_listing_items_push_idx').on(t.channelId, t.pushRequestedAt),
  }),
);

/**
 * The eBay identity of an imported order (docs/ebay/SPEC.md § Data model).
 * Unique on (channel, eBay order id): the webhook and the poll may both
 * deliver an order, and only one import can write this row, in the same
 * transaction as the order itself.
 */
export const ebayOrderLinks = pgTable(
  'ebay_order_links',
  {
    id: pk(),
    companyId: companyId(),
    orderId: uuid('order_id').notNull().references(() => customerOrders.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'restrict' }),
    ebayOrderId: varchar('ebay_order_id', { length: 60 }).notNull(),
    /** Our order line → eBay line item id, sku and quantity, for tracking upload. */
    lineItems: jsonb('line_items').$type<Array<{ orderLineId: string; productId: string; lineItemId: string; sku: string; quantity: number }>>().notNull().default([]),
    buyerUsername: varchar('buyer_username', { length: 120 }),
    shipBy: timestamp('ship_by', { withTimezone: true }),
    currency: varchar('currency', { length: 3 }).notNull(),
    taxCollectedByEbay: boolean('tax_collected_by_ebay').notNull().default(false),
    /** Ships abroad, or through eBay's international hub. */
    overseas: boolean('overseas').notNull().default(false),
    /** eBay's cancel state as last seen (NONE_REQUESTED, IN_PROGRESS, CANCELED). */
    cancelState: varchar('cancel_state', { length: 30 }),
    fulfilmentPushedAt: timestamp('fulfilment_pushed_at', { withTimezone: true }),
    lastModifiedOnEbay: timestamp('last_modified_on_ebay', { withTimezone: true }),
    ...auditTimestamps,
  },
  (t) => ({
    ebayOrderLinksUnq: uniqueIndex('ebay_order_links_channel_order_unq').on(t.channelId, t.ebayOrderId),
    ebayOrderLinksOrderUnq: uniqueIndex('ebay_order_links_order_unq').on(t.orderId),
  }),
);

/** eBay orders that could not be imported, for a person to see and retry. Nothing is discarded. */
export const ebayOrderErrors = pgTable(
  'ebay_order_errors',
  {
    id: pk(),
    companyId: companyId(),
    channelId: uuid('channel_id').references(() => channels.id, { onDelete: 'set null' }),
    ebayOrderId: varchar('ebay_order_id', { length: 60 }).notNull(),
    reason: text('reason').notNull(),
    attempts: integer('attempts').notNull().default(1),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolution: varchar('resolution', { length: 30 }),
    ...auditTimestamps,
  },
  (t) => ({
    ebayOrderErrorsOrderIdx: index('ebay_order_errors_order_idx').on(t.ebayOrderId),
  }),
);
