/**
 * Connecting an eBay seller account (docs/ebay/SPEC.md § Authentication).
 *
 * 1. `startConsent` makes a single-use `state` (a random nonce, stored, and
 *    signed with the server's secret) and returns eBay's consent page address.
 * 2. eBay sends the browser back to the callback with `code` and `state`.
 *    `completeConsent` refuses a state that is unsigned, unknown, expired or
 *    already used, exchanges the code, stores the refresh token encrypted and
 *    links the account to the channel.
 * 3. `status` reports what the Connection screen shows; it never returns a token.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { getEnv } from '../../config/env.js';
import { channelAccounts, channels, ebayOauthStates, ebaySyncLog } from '../../db/schema/index.js';
import { safeEqual } from '../../shared/crypto/encrypt.js';
import { EBAY_SCOPES, getEbayAuth, isEbayFake, pausedApis } from '../../integrations/ebay/index.js';
import { listEbayChannels, loadEbayChannel, type EbayChannel } from './ebay-channels.js';
import { switchStates } from './guard.js';
import { getEbayTokens } from './token.service.js';

/** How long a consent link stays valid. */
export const STATE_TTL_MS = 15 * 60_000;
/** Warn this long before the refresh token expires. */
export const EXPIRY_WARNING_MS = 30 * 86_400_000;

export class EbayConsentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EbayConsentError';
  }
}

function sign(nonce: string): string {
  return createHmac('sha256', getEnv().JWT_SECRET).update(`ebay-consent:${nonce}`).digest('hex').slice(0, 32);
}

export async function startConsent(channelId: string, requestedBy: string): Promise<{ url: string; state: string }> {
  await loadEbayChannel(channelId); // must be an eBay channel
  const nonce = randomBytes(16).toString('hex');
  const db = getDb();
  await db.insert(ebayOauthStates).values({
    nonce,
    channelId,
    environment: getEnv().EBAY_ENV,
    requestedBy,
    expiresAt: new Date(Date.now() + STATE_TTL_MS),
  });
  const state = `${nonce}.${sign(nonce)}`;
  return { url: getEbayAuth().consentUrl(state, EBAY_SCOPES), state };
}

export async function completeConsent(code: string, state: string): Promise<{ channelId: string; accountId: string }> {
  const [nonce, sig] = state.split('.');
  if (!nonce || !sig || !safeEqual(sig, sign(nonce))) throw new EbayConsentError('The sign-in link is not valid. Start again from Integrations → eBay.');
  const db = getDb();
  // Single use: only the first callback can claim the nonce.
  const [claimed] = await db
    .update(ebayOauthStates)
    .set({ usedAt: new Date() })
    .where(and(eq(ebayOauthStates.nonce, nonce), isNull(ebayOauthStates.usedAt), gte(ebayOauthStates.expiresAt, new Date())))
    .returning();
  if (!claimed?.channelId) throw new EbayConsentError('The sign-in link has expired or was already used. Start again from Integrations → eBay.');

  const grant = await getEbayAuth().exchangeCode(code);
  if (!grant.refreshToken) throw new EbayConsentError('eBay did not return a refresh token.');

  const ch = await loadEbayChannel(claimed.channelId);
  let accountId = ch.account?.environment === claimed.environment ? ch.account.id : undefined;
  if (!accountId) {
    const [acc] = await db
      .insert(channelAccounts)
      .values({ provider: 'ebay', environment: claimed.environment, status: 'disconnected', displayName: `eBay (${claimed.environment})` })
      .returning({ id: channelAccounts.id });
    accountId = acc!.id;
  }
  await getEbayTokens().storeGrant(accountId, grant);
  await db.update(channels).set({ accountId, updatedAt: new Date() }).where(eq(channels.id, ch.channel.id));
  return { channelId: ch.channel.id, accountId };
}

/** Today's calls per API, from the sync log. */
export async function callCountsToday(): Promise<Record<string, { calls: number; failed: number }>> {
  const db = getDb();
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const rows = await db
    .select({
      api: ebaySyncLog.api,
      calls: sql<number>`count(*)::int`,
      failed: sql<number>`count(*) filter (where ${ebaySyncLog.status} in ('failed','ambiguous'))::int`,
    })
    .from(ebaySyncLog)
    .where(and(gte(ebaySyncLog.createdAt, start), sql`${ebaySyncLog.status} <> 'dry_run'`))
    .groupBy(ebaySyncLog.api);
  return Object.fromEntries(rows.map((r) => [r.api, { calls: Number(r.calls), failed: Number(r.failed) }]));
}

export interface ChannelStatus {
  channelId: string;
  slug: string;
  name: string;
  marketplaceId: string;
  currency: string;
  paused: boolean;
  settings: EbayChannel['settings'];
  account: null | {
    id: string;
    environment: string;
    displayName: string | null;
    status: string;
    connectedAt: string | null;
    refreshExpiresAt: string | null;
    expiringSoon: boolean;
    lastError: string | null;
  };
}

export function channelStatus(ch: EbayChannel): ChannelStatus {
  const a = ch.account;
  return {
    channelId: ch.channel.id,
    slug: ch.channel.slug,
    name: ch.channel.displayName,
    marketplaceId: ch.profile.marketplaceId,
    currency: ch.profile.currency,
    paused: ch.paused,
    settings: ch.settings,
    account: a
      ? {
          id: a.id,
          environment: a.environment,
          displayName: a.displayName,
          status: a.status,
          connectedAt: a.connectedAt?.toISOString() ?? null,
          refreshExpiresAt: a.refreshExpiresAt?.toISOString() ?? null,
          expiringSoon: !!a.refreshExpiresAt && a.refreshExpiresAt.getTime() - Date.now() < EXPIRY_WARNING_MS,
          lastError: a.lastError,
        }
      : null,
  };
}

export async function connectionStatus() {
  const chs = await listEbayChannels();
  return {
    environment: getEnv().EBAY_ENV,
    usingFake: isEbayFake(),
    switches: switchStates(),
    channels: chs.map(channelStatus),
    callsToday: await callCountsToday(),
    rateLimited: pausedApis(),
  };
}
