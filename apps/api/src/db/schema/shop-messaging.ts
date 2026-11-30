/**
 * Messaging across shops and channels (docs/messaging/SPEC.md).
 *
 * The email system's tables (email.ts) stay as they are; these add the shop
 * (brand) layer, the person's addresses on each channel, consent for the
 * channels other than email, per-shop opt-outs and the list registry.
 * Email consent is still email_contacts.marketing_status with its own log
 * (email_consent_events); SMS and WhatsApp consent live in
 * contact_channel_consent with the same rules, logged in
 * contact_consent_events (append-only, trigger-guarded; migration 0053).
 */
import { sql } from 'drizzle-orm';
import {
  pgTable,
  pgEnum,
  uuid,
  varchar,
  text,
  integer,
  boolean,
  jsonb,
  timestamp,
  bigint,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { pk, companyId } from './common.js';
import { channels } from './channels.js';
import { emailContacts } from './email.js';
import { addressDeliverabilityEnum, messageChannelEnum, messageConsentStatusEnum } from './messaging-enums.js';
export * from './messaging-enums.js';

/** One row per shop that sends messages under its own name (spec 4.1). */
export const messageBrands = pgTable(
  'message_brands',
  {
    id: pk(),
    companyId: companyId(),
    /** The shop's sales channel, e.g. the `filament-store` row. */
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id),
    displayName: varchar('display_name', { length: 120 }).notNull(),
    fromName: varchar('from_name', { length: 120 }).notNull(),
    fromEmail: varchar('from_email', { length: 320 }).notNull(),
    replyTo: varchar('reply_to', { length: 320 }).notNull(),
    baseUrl: text('base_url').notNull(),
    logoUrl: text('logo_url'),
    /** Colours etc. for the email layout: { accent, ink, paper, button }. */
    theme: jsonb('theme').$type<Record<string, string>>().notNull().default({}),
    footerNote: text('footer_note'),
    digestEnabled: boolean('digest_enabled').notNull().default(false),
    /** `materials` (filament) or `categories` (everything else). */
    digestKind: varchar('digest_kind', { length: 32 }).notNull().default('categories'),
    smsSender: varchar('sms_sender', { length: 64 }),
    whatsappSender: varchar('whatsapp_sender', { length: 64 }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    channelUnq: uniqueIndex('message_brands_channel_unq').on(t.channelId),
  }),
);
export type MessageBrand = typeof messageBrands.$inferSelect;

/** How a contact is connected to a shop (spec 4.2). One row per pair. */
export const contactBrands = pgTable(
  'contact_brands',
  {
    id: pk(),
    companyId: companyId(),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => messageBrands.id),
    /** The first way the person reached this shop: order, signup,
     *  back_in_stock, basket, import, admin. */
    via: varchar('via', { length: 32 }).notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    isCustomer: boolean('is_customer').notNull().default(false),
    orderCount: integer('order_count').notNull().default(0),
    firstOrderAt: timestamp('first_order_at', { withTimezone: true }),
    lastOrderAt: timestamp('last_order_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pairUnq: uniqueIndex('contact_brands_pair_unq').on(t.contactId, t.brandId),
    brandIdx: index('contact_brands_brand_idx').on(t.brandId, t.isCustomer),
  }),
);

/** One way to reach a contact on one channel (spec 4.3). */
export const contactAddresses = pgTable(
  'contact_addresses',
  {
    id: pk(),
    companyId: companyId(),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    channel: messageChannelEnum('channel').notNull(),
    /** Lower-case email, or an E.164 phone number. */
    address: varchar('address', { length: 320 }).notNull(),
    isPrimary: boolean('is_primary').notNull().default(true),
    deliverability: addressDeliverabilityEnum('deliverability').notNull().default('ok'),
    /** Where it came from: signup, order_delivery_address, import, admin. */
    source: varchar('source', { length: 64 }).notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    /** The last message the person sent us on this address (WhatsApp's
     *  24-hour reply window). */
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    addressUnq: uniqueIndex('contact_addresses_channel_address_unq').on(t.channel, t.address),
    contactIdx: index('contact_addresses_contact_idx').on(t.contactId, t.channel),
  }),
);

/** Consent on SMS and WhatsApp (spec 4.4). Email consent stays on
 *  email_contacts.marketing_status. Changed only by MessagingConsentService,
 *  which writes the contact_consent_events row first (trigger-guarded). */
export const contactChannelConsent = pgTable(
  'contact_channel_consent',
  {
    id: pk(),
    companyId: companyId(),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    channel: messageChannelEnum('channel').notNull(),
    status: messageConsentStatusEnum('status').notNull().default('none'),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
    source: varchar('source', { length: 64 }).notNull(),
    evidence: jsonb('evidence').$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => ({
    pairUnq: uniqueIndex('contact_channel_consent_pair_unq').on(t.contactId, t.channel),
  }),
);

/** Append-only log of SMS / WhatsApp consent changes (spec 4.4). */
export const contactConsentEvents = pgTable(
  'contact_consent_events',
  {
    id: pk(),
    companyId: companyId(),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => emailContacts.id),
    channel: messageChannelEnum('channel').notNull(),
    fromStatus: messageConsentStatusEnum('from_status'),
    toStatus: messageConsentStatusEnum('to_status').notNull(),
    source: text('source').notNull(),
    actor: text('actor').notNull(),
    reason: text('reason'),
    ip: varchar('ip', { length: 64 }),
    userAgent: text('user_agent'),
    evidence: jsonb('evidence').$type<Record<string, unknown>>(),
    txid: bigint('txid', { mode: 'number' })
      .notNull()
      .default(sql`txid_current()`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    contactIdx: index('contact_consent_events_contact_idx').on(t.contactId, t.channel, t.createdAt),
  }),
);

/** "Not from this shop on this channel" (spec 4.4, D1). */
export const contactBrandOptouts = pgTable(
  'contact_brand_optouts',
  {
    id: pk(),
    companyId: companyId(),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => messageBrands.id),
    channel: messageChannelEnum('channel').notNull(),
    source: varchar('source', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    tripleUnq: uniqueIndex('contact_brand_optouts_unq').on(t.contactId, t.brandId, t.channel),
  }),
);

/** The list registry (spec 4.5). Contacts carry list names in
 *  email_contacts.lists; this records each list's usual shop. Any shop may
 *  still send to any list. */
export const contactLists = pgTable(
  'contact_lists',
  {
    id: pk(),
    companyId: companyId(),
    name: varchar('name', { length: 60 }).notNull(),
    defaultBrandId: uuid('default_brand_id').references(() => messageBrands.id, { onDelete: 'set null' }),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    nameUnq: uniqueIndex('contact_lists_name_unq').on(t.name),
  }),
);

/** Saved audiences (spec 5.5): a named rule tree, re-evaluated whenever a
 *  campaign or automation uses it. */
export const messageAudiences = pgTable(
  'message_audiences',
  {
    id: pk(),
    companyId: companyId(),
    name: varchar('name', { length: 120 }).notNull(),
    description: text('description'),
    tree: jsonb('tree').$type<Record<string, unknown>>().notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    nameUnq: uniqueIndex('message_audiences_name_unq').on(t.name),
  }),
);

export type MessageAudience = typeof messageAudiences.$inferSelect;

/** WhatsApp message templates (spec section 8, phase 5): each one registered
 *  with Meta through Twilio's Content API, here by its Content SID. Outside a
 *  customer's 24-hour reply window, WhatsApp only delivers approved
 *  templates; marketing must use a `marketing` one. `body` is the wording
 *  with {{1}}, {{2}}… where the fill-ins go, for previews. */
export const whatsappTemplates = pgTable(
  'whatsapp_templates',
  {
    id: pk(),
    companyId: companyId(),
    /** The shop that registered it; null = any shop. */
    brandId: uuid('brand_id').references(() => messageBrands.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 120 }).notNull(),
    contentSid: varchar('content_sid', { length: 64 }).notNull(),
    category: varchar('category', { length: 16 }).notNull().default('marketing'),
    language: varchar('language', { length: 16 }).notNull().default('en_GB'),
    body: text('body').notNull(),
    variables: integer('variables').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    sidUnq: uniqueIndex('whatsapp_templates_content_sid_unq').on(t.contentSid),
  }),
);

export type WhatsappTemplate = typeof whatsappTemplates.$inferSelect;
