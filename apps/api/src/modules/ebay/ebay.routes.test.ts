import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { channelAccounts, channels } from '../../db/schema/index.js';
import { decrypt } from '../../shared/crypto/encrypt.js';
import { installFakes, makeEbayChannel } from './testing.js';
import { loadEbayChannel } from './ebay-channels.js';

let app: FastifyInstance;
let token: string;
let channelId: string;
let fakes: ReturnType<typeof installFakes>;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  token = app.jwt.sign({ userId: 'op', companyId: 'x', email: 'op@example.com', roles: ['admin'] });
  fakes = installFakes();
  channelId = await makeEbayChannel();
});

afterAll(async () => {
  const db = getDb();
  const ch = await loadEbayChannel(channelId);
  await db.delete(channels).where(eq(channels.id, channelId));
  if (ch.account) await db.delete(channelAccounts).where(eq(channelAccounts.id, ch.account.id));
  await app.close();
});

const auth = () => ({ authorization: `Bearer ${token}` });

async function connectUrl(): Promise<string> {
  const res = await app.inject({ method: 'POST', url: `/api/v1/ebay/channels/${channelId}/connect`, headers: auth() });
  expect(res.statusCode).toBe(200);
  return res.json().data.url as string;
}

describe('eBay admin routes', () => {
  it('every /api/v1/ebay route needs sign-in', async () => {
    for (const [method, url] of [
      ['GET', '/api/v1/ebay/status'],
      ['GET', '/api/v1/ebay/usage'],
      ['POST', `/api/v1/ebay/channels/${channelId}/connect`],
      ['POST', `/api/v1/ebay/channels/${channelId}/pause`],
      ['PATCH', `/api/v1/ebay/channels/${channelId}/settings`],
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('status shows the channel as not connected, with every switch off', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/ebay/status', headers: auth() });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    const mine = data.channels.find((c: { channelId: string }) => c.channelId === channelId);
    expect(mine.account).toBeNull();
    expect(mine.paused).toBe(false);
    expect(data.switches.EBAY_STOCK_PUSH_ENABLED).toBe(false);
    expect(data.switches.EBAY_LISTING_MODE).toBe('');
    expect(data.usingFake).toBe(true);
  });

  it('connects through the consent callback and stores the token encrypted, never returning it', async () => {
    const url = new URL(await connectUrl());
    const state = url.searchParams.get('state')!;
    const cb = await app.inject({ method: 'GET', url: `/api/ebay/oauth/callback?code=good-code&state=${encodeURIComponent(state)}` });
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toContain('connected=1');

    const ch = await loadEbayChannel(channelId);
    expect(ch.account?.status).toBe('connected');
    expect(decrypt(ch.account!.refreshTokenEnc!)).toBe('fake-refresh-good-code');

    const status = await app.inject({ method: 'GET', url: '/api/v1/ebay/status', headers: auth() });
    expect(status.body).not.toContain('fake-refresh');
    expect(status.body).not.toContain('fake-access');
    expect(status.body).not.toContain('refreshTokenEnc');
    const mine = status.json().data.channels.find((c: { channelId: string }) => c.channelId === channelId);
    expect(mine.account.status).toBe('connected');
    expect(mine.account.expiringSoon).toBe(false);
  });

  it('refuses a reused state', async () => {
    const state = new URL(await connectUrl()).searchParams.get('state')!;
    const first = await app.inject({ method: 'GET', url: `/api/ebay/oauth/callback?code=c1&state=${encodeURIComponent(state)}` });
    expect(first.headers.location).toContain('connected=1');
    const before = fakes.auth.exchangeCalls;
    const again = await app.inject({ method: 'GET', url: `/api/ebay/oauth/callback?code=c2&state=${encodeURIComponent(state)}` });
    expect(again.headers.location).toContain('error=');
    expect(fakes.auth.exchangeCalls).toBe(before);
  });

  it('refuses a wrong or forged state', async () => {
    const state = new URL(await connectUrl()).searchParams.get('state')!;
    const [nonce] = state.split('.');
    const before = fakes.auth.exchangeCalls;
    for (const bad of [`${nonce}.0000000000000000`, 'nonsense', `${'a'.repeat(32)}.${state.split('.')[1]}`]) {
      const res = await app.inject({ method: 'GET', url: `/api/ebay/oauth/callback?code=c&state=${encodeURIComponent(bad)}` });
      expect(res.headers.location).toContain('error=');
    }
    expect(fakes.auth.exchangeCalls).toBe(before);
  });

  it('pauses and resumes the channel', async () => {
    const p = await app.inject({ method: 'POST', url: `/api/v1/ebay/channels/${channelId}/pause`, headers: auth() });
    expect(p.json().data.paused).toBe(true);
    expect((await loadEbayChannel(channelId)).paused).toBe(true);
    const r = await app.inject({ method: 'POST', url: `/api/v1/ebay/channels/${channelId}/resume`, headers: auth() });
    expect(r.json().data.paused).toBe(false);
    expect((await loadEbayChannel(channelId)).paused).toBe(false);
  });

  it('updates settings field by field and refuses a bad value', async () => {
    const ok = await app.inject({ method: 'PATCH', url: `/api/v1/ebay/channels/${channelId}/settings`, headers: auth(), payload: { quantityCap: 5 } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.quantityCap).toBe(5);
    expect(ok.json().data.dropshipBuffer).toBe(2);
    const bad = await app.inject({ method: 'PATCH', url: `/api/v1/ebay/channels/${channelId}/settings`, headers: auth(), payload: { quantityCap: -1 } });
    expect(bad.statusCode).toBe(400);
  });

  it('a channel that is not an eBay channel is 404', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/ebay/channels/00000000-0000-4000-8000-000000000000/pause', headers: auth() });
    expect(res.statusCode).toBe(404);
  });
});
