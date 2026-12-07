/**
 * eBay integration tables (docs/ebay/SPEC.md § Data model). Everything here is
 * specific to eBay; the channel-keyed tables that any marketplace could reuse
 * (accounts, scope, rules, delivery costs) live beside `channels`.
 */
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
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
