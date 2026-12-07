/**
 * Section 1: token store, sync log and guard, against the test database and
 * the fake eBay.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { channelAccounts, ebayAlerts, ebaySyncLog } from '../../db/schema/index.js';
import { decrypt } from '../../shared/crypto/encrypt.js';
import { EbayAmbiguousError, EbayHttpError, EbayTokenRevokedError } from '../../integrations/ebay/index.js';
import { getEbayTokens, REFRESH_MARGIN_MS } from './token.service.js';
import { EbayBlindRetryRefusedError, EbayCallInProgressError, findLogged, redact, runLogged } from './sync-log.js';
import { EbayOutboundRefusedError, outboundMode } from './guard.js';
import { makeEbayRig, withEnv, type EbayTestRig } from './testing.js';
import { callContext } from './ebay-channels.js';
import { runTokenCheck } from './token-check.js';

const rigs: EbayTestRig[] = [];
async function rig(opts?: Parameters<typeof makeEbayRig>[0]) {
  const r = await makeEbayRig(opts);
  rigs.push(r);
  return r;
}

afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  for (const r of rigs) await r.cleanup();
});

describe('token store', () => {
  it('stores the refresh token encrypted and the access token is served from the cache', async () => {
    const r = await rig();
    const db = getDb();
    const [acc] = await db.select().from(channelAccounts).where(eq(channelAccounts.id, r.accountId));
    expect(acc!.status).toBe('connected');
    expect(acc!.refreshTokenEnc).not.toContain('fake-refresh');
    expect(decrypt(acc!.refreshTokenEnc!)).toBe(`fake-refresh-code-${r.accountId}`);
    const before = r.auth.refreshCalls;
    await getEbayTokens().getAccessToken(r.accountId);
    expect(r.auth.refreshCalls).toBe(before);
  });

  it('refreshes five minutes before expiry, not earlier, and logs the refresh', async () => {
    const r = await rig();
    vi.useFakeTimers({ toFake: ['Date'] });
    const ttl = r.auth.accessTtl * 1000;
    vi.setSystemTime(Date.now() + ttl - REFRESH_MARGIN_MS - 60_000);
    await getEbayTokens().getAccessToken(r.accountId);
    expect(r.auth.refreshCalls).toBe(0);
    vi.setSystemTime(Date.now() + 120_000);
    const t = await getEbayTokens().getAccessToken(r.accountId);
    expect(r.auth.refreshCalls).toBe(1);
    expect(t).toMatch(/^fake-access-/);
    const db = getDb();
    const logged = await db.select().from(ebaySyncLog).where(eq(ebaySyncLog.entityId, r.accountId));
    expect(logged.some((l) => l.operation === 'refresh_access_token' && l.status === 'succeeded')).toBe(true);
    expect(JSON.stringify(logged)).not.toContain('fake-access');
  });

  it('ten concurrent callers share one refresh', async () => {
    const r = await rig();
    const tokens = getEbayTokens();
    const out = await Promise.all(Array.from({ length: 10 }, () => tokens.forceRefresh(r.accountId)));
    expect(r.auth.refreshCalls).toBe(1);
    expect(new Set(out).size).toBe(1);
  });

  it('a forced refresh after a 401 never hands back the token that was just refused', async () => {
    const r = await rig();
    const tokens = getEbayTokens();
    const first = await tokens.forceRefresh(r.accountId);
    const second = await tokens.forceRefresh(r.accountId);
    expect(second).not.toBe(first);
    expect(r.auth.refreshCalls).toBe(2);
  });

  it('callers that find the token expired just after a refresh reuse it', async () => {
    const r = await rig();
    const tokens = getEbayTokens();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + r.auth.accessTtl * 1000);
    const a = await tokens.getAccessToken(r.accountId);
    const b = await tokens.getAccessToken(r.accountId);
    expect(a).toBe(b);
    expect(r.auth.refreshCalls).toBe(1);
  });

  it('a revoked refresh token marks the account, raises an alert and stops calls', async () => {
    const r = await rig();
    r.auth.revoke(`fake-refresh-code-${r.accountId}`);
    await expect(getEbayTokens().forceRefresh(r.accountId)).rejects.toBeInstanceOf(EbayTokenRevokedError);
    const db = getDb();
    const [acc] = await db.select().from(channelAccounts).where(eq(channelAccounts.id, r.accountId));
    expect(acc!.status).toBe('revoked');
    const ch = await r.channel();
    const alerts = await db.select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `authorisation_revoked:${r.accountId}`));
    expect(alerts).toHaveLength(1);
    // Every later call refuses without asking eBay.
    const before = r.auth.refreshCalls;
    await expect(getEbayTokens().getAccessToken(r.accountId)).rejects.toBeInstanceOf(EbayTokenRevokedError);
    expect(r.auth.refreshCalls).toBe(before);
    expect(() => callContext(ch)).toThrow(/no connected account/);
    const calls = r.fake.calls.length;
    await expect(r.fake.listing.getOffers({ accountId: r.accountId, marketplaceId: 'M', contentLanguage: 'L' }, 'SKU')).rejects.toBeInstanceOf(EbayTokenRevokedError);
    expect(r.fake.calls.length).toBe(calls);
  });

  it('warns 30 days before the refresh token expires, once per cause', async () => {
    const r = await rig();
    const db = getDb();
    await db.update(channelAccounts).set({ refreshExpiresAt: new Date(Date.now() + 10 * 86_400_000) }).where(eq(channelAccounts.id, r.accountId));
    await runTokenCheck();
    await runTokenCheck();
    const rows = await db.select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `token_expiring:${r.accountId}`));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.count).toBe(2);
    // Reconnected: far expiry resolves it.
    await db.update(channelAccounts).set({ refreshExpiresAt: new Date(Date.now() + 400 * 86_400_000) }).where(eq(channelAccounts.id, r.accountId));
    await runTokenCheck();
    const [after] = await db.select().from(ebayAlerts).where(eq(ebayAlerts.id, rows[0]!.id));
    expect(after!.resolvedAt).not.toBeNull();
  });
});

describe('sync log', () => {
  const call = (key: string) => ({ api: 'inventory' as const, entityType: 'test', entityId: key, operation: 'createOffer', key, request: { sku: 'A', authorization: 'Bearer secret-token' } });

  it('the same key twice makes one call and returns the stored result', async () => {
    const key = `t:${randomUUID()}`;
    const fn = vi.fn(async () => ({ offerId: 'o-1' }));
    const a = await runLogged(call(key), fn);
    const b = await runLogged(call(key), fn);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(a).toMatchObject({ status: 'succeeded', result: { offerId: 'o-1' }, skipped: false });
    expect(b).toMatchObject({ status: 'succeeded', result: { offerId: 'o-1' }, skipped: true });
  });

  it('after an ambiguous result the reconcile step runs before any retry', async () => {
    const key = `t:${randomUUID()}`;
    await expect(runLogged(call(key), async () => { throw new EbayAmbiguousError('inventory', 'timeout'); })).rejects.toBeInstanceOf(EbayAmbiguousError);
    expect((await findLogged(key))!.status).toBe('ambiguous');
    const fn = vi.fn(async () => ({ offerId: 'second' }));
    const reconcile = vi.fn(async () => ({ done: true as const, result: { offerId: 'first' } }));
    const out = await runLogged(call(key), fn, { reconcile });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(fn).not.toHaveBeenCalled();
    expect(out).toMatchObject({ status: 'succeeded', result: { offerId: 'first' }, reconciled: true });
  });

  it('when reconcile finds nothing happened, the call is made', async () => {
    const key = `t:${randomUUID()}`;
    await runLogged(call(key), async () => { throw new EbayAmbiguousError('inventory', 'timeout'); }).catch(() => {});
    const order: string[] = [];
    const out = await runLogged(call(key), async () => { order.push('call'); return 'x'; }, { reconcile: async () => { order.push('reconcile'); return { done: false }; } });
    expect(order).toEqual(['reconcile', 'call']);
    expect(out.status).toBe('succeeded');
  });

  it('refuses a blind retry after an ambiguous result', async () => {
    const key = `t:${randomUUID()}`;
    await runLogged(call(key), async () => { throw new EbayAmbiguousError('inventory', 'timeout'); }).catch(() => {});
    const fn = vi.fn(async () => 'x');
    await expect(runLogged(call(key), fn)).rejects.toBeInstanceOf(EbayBlindRetryRefusedError);
    expect(fn).not.toHaveBeenCalled();
  });

  it('a plain failure may be retried', async () => {
    const key = `t:${randomUUID()}`;
    await runLogged(call(key), async () => { throw new EbayHttpError('inventory', 400); }).catch(() => {});
    const row = await findLogged(key);
    expect(row!.status).toBe('failed');
    expect(row!.httpStatus).toBe(400);
    const out = await runLogged(call(key), async () => 'ok');
    expect(out).toMatchObject({ status: 'succeeded', result: 'ok' });
    expect((await findLogged(key))!.attempts).toBe(2);
  });

  it('a fresh claim by another worker is busy; a stale one is reconciled', async () => {
    const key = `t:${randomUUID()}`;
    const db = getDb();
    await db.insert(ebaySyncLog).values({ companyId: '11111111-1111-4111-8111-111111111111', api: 'inventory', entityType: 'test', entityId: key, operation: 'x', idempotencyKey: key, status: 'in_progress', claimedAt: new Date() });
    await expect(runLogged(call(key), async () => 'x', { reconcile: async () => ({ done: false }) })).rejects.toBeInstanceOf(EbayCallInProgressError);
    await db.update(ebaySyncLog).set({ claimedAt: new Date(Date.now() - 3600_000) }).where(eq(ebaySyncLog.idempotencyKey, key));
    const reconcile = vi.fn(async () => ({ done: true as const, result: 'found' }));
    await expect(runLogged(call(key), async () => 'x', { reconcile })).resolves.toMatchObject({ result: 'found' });
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it('excerpts contain no token', async () => {
    const key = `t:${randomUUID()}`;
    await runLogged(call(key), async () => ({ access_token: 'abc', buyer: { username: 'real_person', email: 'x@example.com' } }));
    const row = await findLogged(key);
    const text = JSON.stringify([row!.requestExcerpt, row!.responseExcerpt]);
    expect(text).not.toContain('secret-token');
    expect(text).not.toContain('abc');
    expect(text).not.toContain('real_person');
    expect(redact({ nested: { refresh_token: 'r' } })).toEqual({ nested: { refresh_token: '[redacted]' } });
  });

  it('dry-run makes no call and logs one row', async () => {
    const key = `t:${randomUUID()}`;
    const fn = vi.fn(async () => 'x');
    await expect(runLogged(call(key), fn, { mode: 'dry-run' })).resolves.toEqual({ status: 'dry_run' });
    await runLogged(call(key), fn, { mode: 'dry-run' });
    expect(fn).not.toHaveBeenCalled();
    const db = getDb();
    const rows = await db.select().from(ebaySyncLog).where(eq(ebaySyncLog.idempotencyKey, key));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('dry_run');
    expect(rows[0]!.requestExcerpt).toMatchObject({ sku: 'A' });
  });
});

describe('guard', () => {
  const live = { paused: false };
  const paused = { paused: true };
  let restore: () => void = () => {};
  beforeEach(() => {
    restore = withEnv({
      EBAY_LISTING_MODE: undefined,
      EBAY_STOCK_PUSH_ENABLED: undefined,
      EBAY_ORDER_IMPORT_ENABLED: undefined,
      EBAY_FULFILMENT_PUSH_ENABLED: undefined,
    });
  });
  afterEach(() => restore());

  it('each switch off refuses its kind', () => {
    for (const kind of ['listing', 'setup', 'stock', 'fulfilment', 'order-import'] as const) {
      expect(() => outboundMode(kind, live)).toThrow(EbayOutboundRefusedError);
    }
  });

  it('each switch on allows its kind', () => {
    restore();
    restore = withEnv({ EBAY_LISTING_MODE: 'live', EBAY_STOCK_PUSH_ENABLED: 'true', EBAY_ORDER_IMPORT_ENABLED: 'true', EBAY_FULFILMENT_PUSH_ENABLED: 'true' });
    for (const kind of ['listing', 'setup', 'stock', 'fulfilment', 'order-import', 'cancellation', 'notification'] as const) {
      expect(outboundMode(kind, live)).toBe('live');
    }
  });

  it('Pause refuses every outbound kind and allows order import', () => {
    restore();
    restore = withEnv({ EBAY_LISTING_MODE: 'live', EBAY_STOCK_PUSH_ENABLED: 'true', EBAY_ORDER_IMPORT_ENABLED: 'true', EBAY_FULFILMENT_PUSH_ENABLED: 'true' });
    for (const kind of ['listing', 'setup', 'stock', 'fulfilment', 'cancellation', 'notification'] as const) {
      expect(() => outboundMode(kind, paused)).toThrow(/paused/);
    }
    expect(outboundMode('order-import', paused)).toBe('live');
  });

  it('dry-run listing mode returns dry-run', () => {
    restore();
    restore = withEnv({ EBAY_LISTING_MODE: 'dry-run' });
    expect(outboundMode('listing', live)).toBe('dry-run');
    expect(outboundMode('setup', live)).toBe('dry-run');
  });
});
