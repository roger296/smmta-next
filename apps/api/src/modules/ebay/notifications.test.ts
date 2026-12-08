/**
 * Section 2: the public webhook, signature checks, the inbox, the handlers,
 * replay, and notification set-up.
 */
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { channelAccounts, customerOrders, customers, domainEvents, ebayAlerts, ebayNotifications, orderNotes } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { challengeResponse, normalisePem, resetPublicKeyCacheForTests } from './notification-signature.js';
import { processNotification, registerNotificationHandler, replayNotification, replayWaiting, unregisterNotificationHandler } from './inbox.js';
import { setupNotifications, SUBSCRIBED_TOPICS } from './subscriptions.js';
import { loadEbayChannel } from './ebay-channels.js';
import { makeEbayRig, withEnv, type EbayTestRig } from './testing.js';
import { EbayOutboundRefusedError } from './guard.js';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const KID = `kid-${randomUUID()}`;
/** eBay serves the key on one line between the markers. */
const ONE_LINE_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString().replace(/\n/g, '');

function signed(body: string, kid = KID): string {
  const signature = sign('sha1', Buffer.from(body), { key: privateKey, dsaEncoding: 'der' }).toString('base64');
  return Buffer.from(JSON.stringify({ alg: 'ecdsa', kid, signature, digest: 'SHA1' })).toString('base64');
}

function envelope(topic: string, data: Record<string, unknown> = {}, notificationId = randomUUID()) {
  return JSON.stringify({
    metadata: { topic, schemaVersion: '1.0', deprecated: false },
    notification: { notificationId, eventDate: new Date().toISOString(), publishDate: new Date().toISOString(), publishAttemptCount: 1, data },
  });
}

let app: FastifyInstance;
let r: EbayTestRig;
const rigs: EbayTestRig[] = [];

async function post(body: string, signature?: string) {
  return app.inject({
    method: 'POST',
    url: '/api/webhooks/ebay',
    headers: { 'content-type': 'application/json', ...(signature ? { 'x-ebay-signature': signature } : {}) },
    payload: body,
  });
}

async function inboxRow(notificationId: string) {
  const [row] = await getDb().select().from(ebayNotifications).where(eq(ebayNotifications.notificationId, notificationId));
  return row;
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  for (const x of rigs) await x.cleanup();
  await app.close();
});

async function freshRig(opts?: Parameters<typeof makeEbayRig>[0]) {
  r = await makeEbayRig(opts);
  rigs.push(r);
  resetPublicKeyCacheForTests();
  r.fake.publicKeys.set(KID, { algorithm: 'ECDSA', digest: 'SHA1', key: ONE_LINE_PEM });
  return r;
}

afterEach(() => vi.useRealTimers());

describe('challenge', () => {
  it('answers with sha256(challenge code + verification token + endpoint), matching a known vector', async () => {
    expect(
      challengeResponse('a8628072-3d33-45ee-9004-bee86830a22d', '71745723-d031-455c-bfa5-f90d11b4f20a-verification-0123', 'https://www.example.com/api/webhooks/ebay'),
    ).toBe('1dfad6c90de68b331d9726d0fa9e9699aa9f3f1352dc3c49f1e19d32c4bb5583');
    const restore = withEnv({ EBAY_VERIFICATION_TOKEN: '71745723-d031-455c-bfa5-f90d11b4f20a-verification-0123', EBAY_WEBHOOK_PUBLIC_URL: 'https://www.example.com/api/webhooks/ebay' });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/webhooks/ebay?challenge_code=a8628072-3d33-45ee-9004-bee86830a22d' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ challengeResponse: '1dfad6c90de68b331d9726d0fa9e9699aa9f3f1352dc3c49f1e19d32c4bb5583' });
    } finally {
      restore();
    }
  });

  it('normalises eBay’s one-line key', () => {
    expect(normalisePem(ONE_LINE_PEM)).toMatch(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]{1,64}\n/);
  });
});

describe('signature', () => {
  it('accepts a valid payload, needs no sign-in, and stores it once', async () => {
    await freshRig();
    const id = randomUUID();
    const body = envelope('TEST_TOPIC', { x: 1 }, id);
    const res = await post(body, signed(body));
    expect(res.statusCode).toBe(200);
    const row = await inboxRow(id);
    expect(row?.topic).toBe('TEST_TOPIC');
    expect(row?.status).toBe('received');
  });

  it('refuses a changed body, a changed signature and an unknown key id with 412, storing nothing', async () => {
    await freshRig();
    const id = randomUUID();
    const body = envelope('TEST_TOPIC', {}, id);
    const sig = signed(body);
    expect((await post(body.replace('TEST_TOPIC', 'TEST_TOPIX'), sig)).statusCode).toBe(412);
    const other = JSON.parse(Buffer.from(sig, 'base64').toString());
    other.signature = sign('sha1', Buffer.from('something else'), { key: privateKey, dsaEncoding: 'der' }).toString('base64');
    expect((await post(body, Buffer.from(JSON.stringify(other)).toString('base64'))).statusCode).toBe(412);
    expect((await post(body, signed(body, 'kid-nobody-knows'))).statusCode).toBe(412);
    expect((await post(body)).statusCode).toBe(412);
    expect(await inboxRow(id)).toBeUndefined();
  });

  it('fetches the key once within the hour and again after it', async () => {
    await freshRig();
    vi.useFakeTimers({ toFake: ['Date'] });
    const send = async () => {
      const body = envelope('TEST_TOPIC');
      expect((await post(body, signed(body))).statusCode).toBe(200);
    };
    await send();
    await send();
    expect(r.fake.callsTo('getPublicKey')).toHaveLength(1);
    vi.setSystemTime(Date.now() + 61 * 60_000);
    await send();
    expect(r.fake.callsTo('getPublicKey')).toHaveLength(2);
  });
});

describe('inbox', () => {
  it('the same notification delivered three times is stored and processed once', async () => {
    await freshRig();
    const id = randomUUID();
    const body = envelope('TEST_ONCE', {}, id);
    for (let i = 0; i < 3; i++) expect((await post(body, signed(body))).statusCode).toBe(200);
    const rows = await getDb().select().from(ebayNotifications).where(eq(ebayNotifications.notificationId, id));
    expect(rows).toHaveLength(1);
    const events = await getDb().select().from(domainEvents).where(and(eq(domainEvents.eventType, 'ebay.notification_received'), eq(domainEvents.aggregateId, rows[0]!.id)));
    expect(events).toHaveLength(1);
    const handle = vi.fn(async () => 'processed' as const);
    registerNotificationHandler('TEST_ONCE', { needsOrderImport: false, handle });
    try {
      await processNotification(rows[0]!.id);
      await processNotification(rows[0]!.id);
      await processNotification(rows[0]!.id);
      expect(handle).toHaveBeenCalledTimes(1);
    } finally {
      unregisterNotificationHandler('TEST_ONCE');
    }
  });

  it('an unhandled topic is stored, and replay processes it once a handler exists', async () => {
    await freshRig();
    const id = randomUUID();
    const body = envelope('TEST_LATER', {}, id);
    await post(body, signed(body));
    const row = (await inboxRow(id))!;
    expect(await processNotification(row.id)).toBe('unhandled');
    const handle = vi.fn(async () => 'processed' as const);
    registerNotificationHandler('TEST_LATER', { needsOrderImport: false, handle });
    try {
      expect(await replayWaiting('TEST_LATER')).toMatchObject({ processed: 1 });
      expect(await replayNotification(row.id)).toBe('already_done');
      expect(handle).toHaveBeenCalledTimes(1);
      expect((await inboxRow(id))!.status).toBe('processed');
    } finally {
      unregisterNotificationHandler('TEST_LATER');
    }
  });

  it('with EBAY_ORDER_IMPORT_ENABLED=false an order event is stored and nothing is processed', async () => {
    await freshRig();
    const restore = withEnv({ EBAY_ORDER_IMPORT_ENABLED: 'false' });
    try {
      const id = randomUUID();
      const body = envelope('ORDER_RETURN_ACTIVITY', { activityType: 'RETURN_REQUESTED', orderReturn: { returnId: `ret-${id}`, returnLineItems: [{ orderId: 'nope' }] } }, id);
      expect((await post(body, signed(body))).statusCode).toBe(200);
      const row = (await inboxRow(id))!;
      expect(await processNotification(row.id)).toBe('held');
      const alerts = await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `return:ret-${id}:RETURN_REQUESTED`));
      expect(alerts).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('a failing handler marks the row failed so the job retries it', async () => {
    await freshRig();
    const id = randomUUID();
    const body = envelope('TEST_FAIL', {}, id);
    await post(body, signed(body));
    registerNotificationHandler('TEST_FAIL', { needsOrderImport: false, handle: async () => { throw new Error('boom'); } });
    try {
      const row = (await inboxRow(id))!;
      await expect(processNotification(row.id)).rejects.toThrow('boom');
      expect((await inboxRow(id))!.status).toBe('failed');
    } finally {
      unregisterNotificationHandler('TEST_FAIL');
    }
  });
});

describe('handlers', () => {
  it('revocation marks the account revoked, pauses the channel and alerts', async () => {
    await freshRig();
    const id = randomUUID();
    const body = envelope('AUTHORIZATION_REVOCATION', { username: 'someone', userId: 'u1', revokeReason: 'REVOKED_BY_USER' }, id);
    await post(body, signed(body));
    expect(await processNotification((await inboxRow(id))!.id)).toBe('processed');
    const ch = await loadEbayChannel(r.channelId);
    expect(ch.paused).toBe(true);
    const [acc] = await getDb().select().from(channelAccounts).where(eq(channelAccounts.id, r.accountId));
    expect(acc!.status).toBe('revoked');
    expect(await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `authorisation_revoked:${r.accountId}`))).toHaveLength(1);
  });

  it('account deletion flags the buyer’s marketplace entry (B30)', async () => {
    await freshRig();
    const username = `buyer_${randomUUID().slice(0, 8)}`;
    const [c] = await getDb()
      .insert(customers)
      .values({ companyId: getSingletonCompanyId(), name: 'Deletion test', marketplaceUsernames: [{ marketplace: 'ebay', username }, { marketplace: 'etsy', username }] })
      .returning();
    const id = randomUUID();
    const body = envelope('MARKETPLACE_ACCOUNT_DELETION', { username, userId: 'x' }, id);
    await post(body, signed(body));
    expect(await processNotification((await inboxRow(id))!.id)).toBe('processed');
    const [after] = await getDb().select().from(customers).where(eq(customers.id, c!.id));
    const entries = after!.marketplaceUsernames;
    expect(entries.find((e) => e.marketplace === 'ebay')?.deletionRequestedAt).toBeTruthy();
    expect(entries.find((e) => e.marketplace === 'etsy')?.deletionRequestedAt).toBeUndefined();
    await getDb().delete(customers).where(eq(customers.id, c!.id));
  });

  it('a return adds an order note and raises an alert (B29)', async () => {
    await freshRig();
    const restore = withEnv({ EBAY_ORDER_IMPORT_ENABLED: 'true' });
    const ebayOrderId = `19-${randomUUID().slice(0, 8)}`;
    const db = getDb();
    const [cust] = await db.insert(customers).values({ companyId: getSingletonCompanyId(), name: 'Return test' }).returning();
    const [order] = await db
      .insert(customerOrders)
      .values({ companyId: getSingletonCompanyId(), orderNumber: `RT-${ebayOrderId}`, customerId: cust!.id, orderDate: '2026-12-01', sourceChannel: 'EBAY', thirdPartyOrderId: ebayOrderId })
      .returning();
    try {
      const id = randomUUID();
      const body = envelope('ORDER_RETURN_ACTIVITY', { activityType: 'RETURN_REQUESTED', orderReturn: { returnId: 'R1', returnLineItems: [{ orderId: ebayOrderId, orderLineItemId: 'l1' }] } }, id);
      await post(body, signed(body));
      expect(await processNotification((await inboxRow(id))!.id)).toBe('processed');
      const notes = await db.select().from(orderNotes).where(eq(orderNotes.orderId, order!.id));
      expect(notes).toHaveLength(1);
      expect(notes[0]!.note).toContain('eBay return R1');
      expect(await db.select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, 'return:R1:RETURN_REQUESTED'))).toHaveLength(1);
    } finally {
      restore();
      await db.delete(orderNotes).where(eq(orderNotes.orderId, order!.id));
      await db.delete(customerOrders).where(eq(customerOrders.id, order!.id));
      await db.delete(customers).where(eq(customers.id, cust!.id));
    }
  });
});

describe('notification set-up', () => {
  const env = { EBAY_WEBHOOK_PUBLIC_URL: 'https://admin.example.com/api/webhooks/ebay', EBAY_VERIFICATION_TOKEN: 'v'.repeat(40) };

  it('creates one destination and each subscription, idempotently', async () => {
    await freshRig();
    const restore = withEnv(env);
    try {
      const first = await setupNotifications(await r.channel());
      expect(first.created).toEqual([...SUBSCRIBED_TOPICS]);
      const second = await setupNotifications(await r.channel());
      expect(second.created).toEqual([]);
      expect(second.existing).toEqual([...SUBSCRIBED_TOPICS]);
      expect(second.destinationId).toBe(first.destinationId);
      expect(r.fake.destinations.size).toBe(1);
      expect(r.fake.subscriptions.size).toBe(SUBSCRIBED_TOPICS.length);
      expect(JSON.stringify(r.fake.calls)).not.toContain(env.EBAY_VERIFICATION_TOKEN);
    } finally {
      restore();
    }
  });

  it('refuses while paused, and without the public address or token', async () => {
    await freshRig({ paused: true });
    const restore = withEnv(env);
    try {
      await expect(setupNotifications(await r.channel())).rejects.toBeInstanceOf(EbayOutboundRefusedError);
    } finally {
      restore();
    }
    await freshRig();
    const restore2 = withEnv({ EBAY_WEBHOOK_PUBLIC_URL: '', EBAY_VERIFICATION_TOKEN: '' });
    try {
      await expect(setupNotifications(await r.channel())).rejects.toThrow(/EBAY_WEBHOOK_PUBLIC_URL/);
    } finally {
      restore2();
    }
  });

  it('the set-up, inbox and replay routes need sign-in; the webhook does not', async () => {
    await freshRig();
    for (const [method, url] of [
      ['POST', `/api/v1/ebay/channels/${r.channelId}/notifications/setup`],
      ['GET', '/api/v1/ebay/notifications'],
      ['POST', `/api/v1/ebay/notifications/${randomUUID()}/replay`],
    ] as const) {
      expect((await app.inject({ method, url })).statusCode, url).toBe(401);
    }
    const body = envelope('TEST_TOPIC');
    const v1 = await app.inject({ method: 'POST', url: '/api/v1/webhooks/ebay', headers: { 'content-type': 'application/json', 'x-ebay-signature': signed(body) }, payload: body });
    expect(v1.statusCode).toBe(200);
  });
});

describe('notification set-up after the destination disappears', () => {
  it('creates a new destination when eBay no longer has the one recorded', async () => {
    await freshRig();
    const restore = withEnv({ EBAY_WEBHOOK_PUBLIC_URL: 'https://admin.example.com/api/webhooks/ebay', EBAY_VERIFICATION_TOKEN: 'w'.repeat(40) });
    try {
      const first = await setupNotifications(await r.channel());
      r.fake.destinations.clear();
      r.fake.subscriptions.clear();
      const second = await setupNotifications(await r.channel());
      expect(second.destinationId).not.toBe(first.destinationId);
      expect(r.fake.destinations.has(second.destinationId)).toBe(true);
      expect(second.created).toEqual([...SUBSCRIBED_TOPICS]);
    } finally {
      restore();
    }
  });
});
