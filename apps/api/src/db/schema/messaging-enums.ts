/**
 * Enums shared by the email and messaging schema files. Kept apart, with no
 * imports, so email.ts and messaging.ts can both use them without a cycle.
 */
import { pgEnum } from 'drizzle-orm/pg-core';

/** How a message travels. Distinct from the sales `channels` table. */
export const messageChannelEnum = pgEnum('message_channel', ['email', 'sms', 'whatsapp']);
export type MessageChannel = (typeof messageChannelEnum.enumValues)[number];

/** Consent on a non-email channel. `none` = never asked or given (a phone
 *  number taken from a delivery address starts here). */
export const messageConsentStatusEnum = pgEnum('message_consent_status', ['none', 'transactional_only', 'all', 'never']);
export type MessageConsentStatus = (typeof messageConsentStatusEnum.enumValues)[number];

export const addressDeliverabilityEnum = pgEnum('address_deliverability', [
  'ok',
  'soft_bounce',
  'hard_bounce',
  'complained',
  'invalid',
  'blocked',
]);

export type AddressDeliverability = (typeof addressDeliverabilityEnum.enumValues)[number];
