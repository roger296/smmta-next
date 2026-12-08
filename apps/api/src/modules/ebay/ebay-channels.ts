/**
 * eBay channels: a `channels` row of kind MARKETPLACE whose config carries a
 * `siteProfile`. Nothing assumes there is only one (decision D13): every
 * function takes the channel, and `listEbayChannels` returns them all.
 */
import { and, eq, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { channelAccounts, channels } from '../../db/schema/index.js';
import type { EbayCallContext } from '../../integrations/ebay/index.js';
import { settingsFor, type EbayChannelSettings } from './channel-settings.js';
import { siteProfileFor, type EbaySiteProfile } from './site-profile.js';

export type ChannelRow = typeof channels.$inferSelect;
export type AccountRow = typeof channelAccounts.$inferSelect;

export interface EbayChannel {
  channel: ChannelRow;
  profile: EbaySiteProfile;
  settings: EbayChannelSettings;
  account: AccountRow | null;
  paused: boolean;
}

export class EbayChannelNotFoundError extends Error {
  constructor(id: string) {
    super(`eBay channel ${id} not found`);
    this.name = 'EbayChannelNotFoundError';
  }
}

export class EbayNotConnectedError extends Error {
  constructor(channelSlug: string) {
    super(`eBay channel ${channelSlug} has no connected account; connect it from Integrations → eBay`);
    this.name = 'EbayNotConnectedError';
  }
}

/** True for a channel row that is an eBay site. */
export function isEbayChannelRow(c: Pick<ChannelRow, 'kind' | 'config'>): boolean {
  return c.kind === 'MARKETPLACE' && !!(c.config && typeof c.config === 'object' && 'siteProfile' in c.config);
}

function toEbayChannel(channel: ChannelRow, account: AccountRow | null): EbayChannel {
  return {
    channel,
    profile: siteProfileFor(channel),
    settings: settingsFor(channel),
    account,
    paused: channel.config?.paused === true,
  };
}

export async function listEbayChannels(): Promise<EbayChannel[]> {
  const db = getDb();
  const rows = await db
    .select({ channel: channels, account: channelAccounts })
    .from(channels)
    .leftJoin(channelAccounts, eq(channels.accountId, channelAccounts.id))
    .where(and(eq(channels.kind, 'MARKETPLACE'), sql`${channels.config} ? 'siteProfile'`));
  return rows.map((r) => toEbayChannel(r.channel, r.account));
}

export async function loadEbayChannel(channelId: string): Promise<EbayChannel> {
  const db = getDb();
  const [row] = await db
    .select({ channel: channels, account: channelAccounts })
    .from(channels)
    .leftJoin(channelAccounts, eq(channels.accountId, channelAccounts.id))
    .where(eq(channels.id, channelId));
  if (!row || !isEbayChannelRow(row.channel)) throw new EbayChannelNotFoundError(channelId);
  return toEbayChannel(row.channel, row.account);
}

/** The call context for an eBay call on this channel. Throws when no account is connected. */
export function callContext(ch: EbayChannel): EbayCallContext {
  if (!ch.account || ch.account.status !== 'connected') throw new EbayNotConnectedError(ch.channel.slug);
  return { accountId: ch.account.id, marketplaceId: ch.profile.marketplaceId, contentLanguage: ch.profile.contentLanguage };
}

/** Merge keys into a channel's config (read-modify-write in one statement). */
export async function patchChannelConfig(channelId: string, patch: Record<string, unknown>): Promise<void> {
  const db = getDb();
  await db
    .update(channels)
    .set({ config: sql`coalesce(${channels.config}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`, updatedAt: new Date() })
    .where(eq(channels.id, channelId));
}

/** Merge settings into `config.settings`. */
export async function patchChannelSettings(channelId: string, patch: Partial<EbayChannelSettings>): Promise<void> {
  const db = getDb();
  await db
    .update(channels)
    .set({
      config: sql`jsonb_set(coalesce(${channels.config}, '{}'::jsonb), '{settings}', coalesce(${channels.config}->'settings', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
      updatedAt: new Date(),
    })
    .where(eq(channels.id, channelId));
}

/** The Pause switch: instant, per channel. Stops every outbound change; order import carries on. */
export async function setPaused(channelId: string, paused: boolean, by?: string): Promise<void> {
  await patchChannelConfig(channelId, { paused, pausedAt: paused ? new Date().toISOString() : null, pausedBy: paused ? (by ?? null) : null });
}

/** Pause every eBay channel backed by an account (authorisation revoked). */
export async function pauseChannelsForAccount(accountId: string, by: string): Promise<string[]> {
  const db = getDb();
  const rows = await db.select({ id: channels.id }).from(channels).where(eq(channels.accountId, accountId));
  for (const r of rows) await setPaused(r.id, true, by);
  return rows.map((r) => r.id);
}
