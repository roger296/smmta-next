/**
 * Store Analytics (docs/ANALYTICS.md): the shops' own visitor counting, in
 * place of Google Analytics.
 *
 * Cookieless. A visitor is a hash of their IP address and browser with a
 * random salt that changes every day and is deleted after two, so the same
 * person is a new visitor tomorrow and nobody — us included — can turn a
 * hash back into an address. Nothing is stored on the visitor's device.
 *
 * Each event carries the visit's source (email campaign, search, social,
 * another site, direct), copied from the visit's first page that day, so a
 * product viewed three pages after an email click still counts for the
 * email.
 */
import { bigserial, date, index, pgTable, timestamp, uuid, varchar, integer, primaryKey } from 'drizzle-orm/pg-core';
import { companyId } from './common.js';

export const WEB_EVENT_KINDS = ['page_view', 'product_view', 'add_to_cart', 'purchase'] as const;
export type WebEventKind = (typeof WEB_EVENT_KINDS)[number];
export const WEB_SOURCES = ['email', 'search', 'social', 'referral', 'paid', 'direct'] as const;
export type WebSource = (typeof WEB_SOURCES)[number];

export const webEvents = pgTable(
  'web_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    companyId: companyId(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    /** The shop (sales channel) from the storefront's API key; null for a key without one. */
    channelId: uuid('channel_id'),
    kind: varchar('kind', { length: 24 }).notNull(),
    /** Daily visitor hash (see above). */
    visitor: varchar('visitor', { length: 32 }).notNull(),
    path: varchar('path', { length: 512 }).notNull(),
    productId: uuid('product_id'),
    groupId: uuid('group_id'),
    orderId: uuid('order_id'),
    device: varchar('device', { length: 8 }).notNull(),
    /** The visit's source, carried from its entry page. */
    source: varchar('source', { length: 12 }).notNull(),
    referrerHost: varchar('referrer_host', { length: 255 }),
    utmSource: varchar('utm_source', { length: 120 }),
    utmMedium: varchar('utm_medium', { length: 120 }),
    utmCampaign: varchar('utm_campaign', { length: 120 }),
    emailSendId: uuid('email_send_id'),
    emailCampaignId: uuid('email_campaign_id'),
  },
  (t) => ({
    channelTimeIdx: index('web_events_channel_time_idx').on(t.channelId, t.occurredAt),
    timeIdx: index('web_events_time_idx').on(t.occurredAt),
    visitorIdx: index('web_events_visitor_idx').on(t.visitor, t.occurredAt),
    productIdx: index('web_events_product_idx').on(t.productId, t.occurredAt),
    campaignIdx: index('web_events_campaign_idx').on(t.emailCampaignId),
  }),
);

/** One random salt per day for the visitor hash; deleted after two days. */
export const webSalts = pgTable('web_salts', {
  day: date('day').primaryKey(),
  salt: varchar('salt', { length: 64 }).notNull(),
});

/**
 * Daily totals kept after the detailed events are deleted (13 months), so
 * year-on-year traffic survives. Written nightly for the day before.
 * product_id is the all-zero uuid for the shop-wide row.
 */
export const webDailyStats = pgTable(
  'web_daily_stats',
  {
    day: date('day').notNull(),
    channelId: uuid('channel_id').notNull(),
    productId: uuid('product_id').notNull(),
    visitors: integer('visitors').notNull().default(0),
    pageViews: integer('page_views').notNull().default(0),
    productViews: integer('product_views').notNull().default(0),
    addToCarts: integer('add_to_carts').notNull().default(0),
    purchases: integer('purchases').notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.day, t.channelId, t.productId] }),
  }),
);
