/**
 * The eBay token store: keeps each seller account's refresh token encrypted
 * in `channel_accounts`, mints access tokens from it, and caches them.
 *
 *  - Access tokens are refreshed five minutes before they expire.
 *  - Concurrent callers for one account share a single refresh.
 *  - A refused refresh (eBay's invalid_grant) marks the account revoked and
 *    raises an alert; every later call refuses until it is reconnected.
 *  - No token ever leaves this module except to the transports.
 */
import { eq } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { channelAccounts } from '../../db/schema/index.js';
import { decrypt, encrypt } from '../../shared/crypto/encrypt.js';
import {
  EBAY_SCOPES,
  EbayInvalidGrantError,
  EbayTokenRevokedError,
  getEbayAuth,
  type EbayTokenGrant,
  type EbayTokenProvider,
} from '../../integrations/ebay/index.js';
import { raiseAlert } from './alerts.js';
import { recordCall } from './sync-log.js';

/** Refresh this long before the access token expires. */
export const REFRESH_MARGIN_MS = 5 * 60_000;

/** A refresh that finished this recently also answers callers that arrive just after it. */
const JOIN_WINDOW_MS = 5_000;

export class EbayTokenService implements EbayTokenProvider {
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly recent = new Map<string, { token: string; at: number }>();

  async getAccessToken(accountId: string): Promise<string> {
    const account = await this.load(accountId);
    if (account.accessTokenEnc && account.accessTokenExpiresAt && account.accessTokenExpiresAt.getTime() - REFRESH_MARGIN_MS > Date.now()) {
      return decrypt(account.accessTokenEnc);
    }
    return this.refreshShared(accountId, true);
  }

  async forceRefresh(accountId: string): Promise<string> {
    // No await before joining: concurrent callers must all land on one refresh.
    // A forced refresh follows a 401, so it never reuses a refresh that has
    // already finished: that token may be the one eBay just refused.
    return this.refreshShared(accountId, false);
  }

  /** Store a fresh grant from the consent callback. */
  async storeGrant(accountId: string, grant: EbayTokenGrant): Promise<void> {
    const db = getDb();
    const now = Date.now();
    await db
      .update(channelAccounts)
      .set({
        refreshTokenEnc: grant.refreshToken ? encrypt(grant.refreshToken) : undefined,
        refreshExpiresAt: grant.refreshTokenExpiresIn ? new Date(now + grant.refreshTokenExpiresIn * 1000) : undefined,
        accessTokenEnc: encrypt(grant.accessToken),
        accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
        scopes: [...EBAY_SCOPES],
        status: 'connected',
        lastError: null,
        connectedAt: new Date(now),
        updatedAt: new Date(now),
      })
      .where(eq(channelAccounts.id, accountId));
  }

  private async load(accountId: string) {
    const db = getDb();
    const [account] = await db.select().from(channelAccounts).where(eq(channelAccounts.id, accountId));
    if (!account) throw new EbayTokenRevokedError(accountId, 'account not found');
    if (account.status !== 'connected' || !account.refreshTokenEnc) {
      throw new EbayTokenRevokedError(accountId, `account is ${account.status}`);
    }
    return account;
  }

  private refreshShared(accountId: string, reuseRecent: boolean): Promise<string> {
    const running = this.inflight.get(accountId);
    if (running) return running;
    const recent = this.recent.get(accountId);
    if (reuseRecent && recent && Date.now() - recent.at < JOIN_WINDOW_MS) return Promise.resolve(recent.token);
    const p = this.refresh(accountId)
      .then((token) => {
        this.recent.set(accountId, { token, at: Date.now() });
        return token;
      })
      .finally(() => this.inflight.delete(accountId));
    this.inflight.set(accountId, p);
    return p;
  }

  private async refresh(accountId: string): Promise<string> {
    const db = getDb();
    const account = await this.load(accountId);
    let grant: EbayTokenGrant;
    try {
      grant = await getEbayAuth().refresh(decrypt(account.refreshTokenEnc!), account.scopes.length ? account.scopes : EBAY_SCOPES);
    } catch (err) {
      await recordCall({ api: 'identity', entityType: 'channel_account', entityId: accountId, accountId, operation: 'refresh_access_token', status: 'failed', error: (err as Error).message });
      if (err instanceof EbayInvalidGrantError) {
        await db
          .update(channelAccounts)
          .set({ status: 'revoked', accessTokenEnc: null, accessTokenExpiresAt: null, lastError: err.message, updatedAt: new Date() })
          .where(eq(channelAccounts.id, accountId));
        await raiseAlert({
          kind: 'authorisation_revoked',
          causeKey: `authorisation_revoked:${accountId}`,
          severity: 'urgent',
          message: 'eBay no longer accepts this account’s authorisation. Reconnect it from Integrations → eBay → Connection.',
          entityType: 'channel_account',
          entityId: accountId,
        });
        throw new EbayTokenRevokedError(accountId, 'refresh refused');
      }
      throw err;
    }
    const expiresAt = new Date(Date.now() + grant.expiresIn * 1000);
    await db
      .update(channelAccounts)
      .set({ accessTokenEnc: encrypt(grant.accessToken), accessTokenExpiresAt: expiresAt, updatedAt: new Date() })
      .where(eq(channelAccounts.id, accountId));
    await recordCall({ api: 'identity', entityType: 'channel_account', entityId: accountId, accountId, operation: 'refresh_access_token', status: 'succeeded', response: { expiresAt: expiresAt.toISOString() } });
    return grant.accessToken;
  }
}

let _tokens: EbayTokenService | undefined;

/** The process-wide token store (so concurrent callers share refreshes). */
export function getEbayTokens(): EbayTokenService {
  if (!_tokens) _tokens = new EbayTokenService();
  return _tokens;
}

export function resetEbayTokensForTests(): void {
  _tokens = undefined;
}
