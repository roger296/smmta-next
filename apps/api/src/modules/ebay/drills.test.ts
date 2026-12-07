/**
 * Section 11 failure drills against the test database and the fake eBay.
 * A cancellation before its order is drilled in cancellation.test.ts ("a
 * cancellation that arrives before its order is imported…").
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { channelAccounts, customerOrders, domainEvents, ebayListingItems, ebayListings, ebayNotifications, ebayOrderLinks, ebaySyncLog, orderLines, stockItems } from '../../db/schema/index.js';
import { EbayAmbiguousError } from '../../integrations/ebay/index.js';
import { evaluateChannel } from './evaluate.service.js';
import { loadEbayChannel } from './ebay-channels.js';
import { processNotification } from './inbox.js';
import './order-notifications.js';
import { importWithAttempts, pollOrders } from './order-import.service.js';
import { publishListing } from './publish.service.js';
import { resetPublicKeyCacheForTests } from './notification-signature.js';
import { handleStockLevelChanged, markForPush, processPushes, reconcile } from './stock-sync.service.js';
import { makeListingRig, withEnv, type ListingRig } from './testing.js';

let r: ListingRig;
let restore: () => void;
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  r = await makeListingRig();
  restore = withEnv({ EBAY_LISTING_MODE: 'live', EBAY_STOCK_PUSH_ENABLED: 'true', EBAY_ORDER_IMPORT_ENABLED: 'true' });
});
afterEach(async () => {
  vi.useRealTimers();
  restore();
  const db = getDb();
  const links = await db.select().from(ebayOrderLinks).where(eq(ebayOrderLinks.channelId, r.channelId));
  const ids = links.map((l) => l.orderId);
  if (ids.length) {
    await db.delete(ebayOrderLinks).where(inArray(ebayOrderLinks.orderId, ids));
    await db.update(stockItems).set({ status: 'IN_STOCK', salesOrderId: null }).where(inArray(stockItems.salesOrderId, ids));
    await db.delete(orderLines).where(inArray(orderLines.orderId, ids));
    await db.delete(customerOrders).where(inArray(customerOrders.id, ids));
  }
  await db.delete(ebayNotifications).where(like(ebayNotifications.notificationId, `drill-${r.run}-%`));
  await r.cleanupListing();
});

const serverError = () => ({ kind: 'error' as const, error: new EbayAmbiguousError('inventory', 'server_error', 'eBay inventory API: HTTP 500; outcome unknown') });

async function listed(stock: number) {
  const p = await r.product({ stock });
  await r.include('product', p);
  await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
  const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
  expect(await publishListing(l!.id)).toBe('published');
  const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
  return { productId: p, listingId: l!.id, sku: item!.sku };
}

describe('failure drills', () => {
  it('eBay answering 500 for ten minutes: nothing is lost, and work resumes', async () => {
    const a = await listed(6);
    // A new listing waits to be published; stock falls; an order is placed on eBay.
    const b = await r.product({ stock: 4 });
    await r.include('product', b);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [b] });
    const [lb] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, b)));
    await r.setStock(a.productId, 2);
    const order = r.fake.buy(a.sku, 1, { orderId: `27-drill-${r.run}` });

    // Ten one-minute passes while eBay fails every call.
    for (const op of ['bulkUpdatePriceQuantity', 'createOrReplaceInventoryItem', 'getOrders']) r.fake.inject(op, serverError(), 10);
    for (let minute = 0; minute < 10; minute++) {
      await handleStockLevelChanged({ productIds: [a.productId] }).catch(() => {});
      await publishListing(lb!.id).catch(() => {});
      await pollOrders(r.channelId).catch(() => {});
    }
    const ch = await loadEbayChannel(r.channelId);
    expect(ch.channel.config?.orderPollWatermark).toBeUndefined(); // never advanced past a failed poll

    // eBay is back: one more pass of each, and every piece of work is done once.
    await handleStockLevelChanged({ productIds: [a.productId] });
    await reconcile(r.channelId);
    const lbNow = (await getDb().select().from(ebayListings).where(eq(ebayListings.id, lb!.id)))[0]!;
    if (lbNow.status !== 'active') await publishListing(lb!.id);
    await pollOrders(r.channelId);
    await processPushes(r.channelId); // the push the worker runs after the import's allocation
    expect(r.fake.quantityOf(a.sku)).toBe(1); // 2 free, less the eBay order's unit now allocated
    expect((await getDb().select().from(ebayListings).where(eq(ebayListings.id, lb!.id)))[0]!.status).toBe('active');
    expect([...r.fake.offers.values()].filter((o) => o.sku.startsWith(`EBT-${r.run}`))).toHaveLength(2);
    expect(await getDb().select().from(ebayOrderLinks).where(eq(ebayOrderLinks.ebayOrderId, order.orderId))).toHaveLength(1);
  });

  it('every notification delivered three times: stored once, one order', async () => {
    const a = await listed(5);
    const order = r.fake.buy(a.sku, 1, { orderId: `27-drill3-${r.run}` });
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const kid = `kid-drill-${r.run}`;
    resetPublicKeyCacheForTests();
    r.fake.publicKeys.set(kid, { algorithm: 'ECDSA', digest: 'SHA1', key: publicKey.export({ type: 'spki', format: 'pem' }).toString().replace(/\n/g, '') });
    const body = JSON.stringify({ metadata: { topic: 'ORDER_CONFIRMATION' }, notification: { notificationId: `drill-${r.run}-1`, eventDate: new Date().toISOString(), data: { order: { orderId: order.orderId } } } });
    const signature = Buffer.from(JSON.stringify({ alg: 'ecdsa', kid, signature: sign('sha1', Buffer.from(body), { key: privateKey, dsaEncoding: 'der' }).toString('base64'), digest: 'SHA1' })).toString('base64');
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ method: 'POST', url: '/api/webhooks/ebay', headers: { 'content-type': 'application/json', 'x-ebay-signature': signature }, payload: body });
      expect(res.statusCode).toBeLessThan(300);
    }
    const rows = await getDb().select().from(ebayNotifications).where(eq(ebayNotifications.notificationId, `drill-${r.run}-1`));
    expect(rows).toHaveLength(1);
    // The worker processes the row (three times over, too) and imports.
    for (let i = 0; i < 3; i++) await processNotification(rows[0]!.id);
    const events = await getDb().select().from(domainEvents).where(and(eq(domainEvents.eventType, 'ebay.order_import_requested'), sql`${domainEvents.payload}->>'ebayOrderId' = ${order.orderId}`));
    expect(events).toHaveLength(1);
    for (let i = 0; i < 3; i++) await importWithAttempts(r.channelId, order.orderId);
    expect(await getDb().select().from(customerOrders).where(eq(customerOrders.thirdPartyOrderId, order.orderId))).toHaveLength(1);
  });

  it('the access token expiring mid-run is refreshed and the run carries on', async () => {
    const a = await listed(6);
    const b = await listed(6);
    await r.setStock(a.productId, 3);
    await r.setStock(b.productId, 2);
    // The token runs out between two calls of the same pass.
    let first = true;
    const original = r.fake.listing.bulkUpdatePriceQuantity.bind(r.fake.listing);
    vi.spyOn(r.fake.listing, 'bulkUpdatePriceQuantity').mockImplementation(async (ctx, reqs) => {
      const out = await original(ctx, reqs);
      if (first) {
        first = false;
        await getDb().update(channelAccounts).set({ accessTokenExpiresAt: new Date(Date.now() - 60_000) }).where(eq(channelAccounts.id, r.accountId));
      }
      return out;
    });
    const before = (await getDb().select().from(ebaySyncLog).where(and(eq(ebaySyncLog.accountId, r.accountId), eq(ebaySyncLog.operation, 'refresh_access_token')))).length;
    await reconcile(r.channelId);
    expect(r.fake.quantityOf(a.sku)).toBe(3);
    expect(r.fake.quantityOf(b.sku)).toBe(2);
    const after = (await getDb().select().from(ebaySyncLog).where(and(eq(ebaySyncLog.accountId, r.accountId), eq(ebaySyncLog.operation, 'refresh_access_token')))).length;
    expect(after).toBe(before + 1);
  });

  it('a rate-limit window: the pass stops, keeps its work, and finishes once the window has passed', async () => {
    const a = await listed(6);
    await r.setStock(a.productId, 2);
    await handleStockLevelChanged({ productIds: [a.productId] }).catch(() => {});
    r.fake.inject('bulkUpdatePriceQuantity', { kind: 'rate-limit', resetInMs: 60_000 });
    await r.setStock(a.productId, 1);
    await markForPush([a.productId]);
    const res = await processPushes(r.channelId);
    expect(res.rateLimitedUntil).toMatch(/^\d{4}-/);
    r.fake.resetCalls();
    // Inside the window: no call is made at all.
    await processPushes(r.channelId).catch(() => {});
    expect(r.fake.callsTo('bulkUpdatePriceQuantity')).toHaveLength(0);
    const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.sku, a.sku));
    expect(item!.pushRequestedAt).not.toBeNull();
    // After it: the kept work goes out.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 61_000));
    await processPushes(r.channelId);
    expect(r.fake.quantityOf(a.sku)).toBe(1);
  });

  it('the worker stopping half-way through a publish: the restart reads eBay back and never lists twice', async () => {
    const a = await listed(5);
    const [before] = await getDb().select().from(ebayListings).where(eq(ebayListings.id, a.listingId));
    // As if the worker died after eBay acted but before anything was recorded:
    // the listing still queued, its calls' claims left in progress 11 minutes ago.
    await getDb().update(ebayListings).set({ status: 'queued', ebayListingId: null, publishedHash: null }).where(eq(ebayListings.id, a.listingId));
    await getDb()
      .update(ebaySyncLog)
      .set({ status: 'in_progress', result: null, claimedAt: new Date(Date.now() - 11 * 60_000), completedAt: null })
      .where(and(eq(ebaySyncLog.entityType, 'ebay_listing'), eq(ebaySyncLog.entityId, a.listingId)));
    r.fake.resetCalls();
    expect(await publishListing(a.listingId)).toBe('published');
    const [after] = await getDb().select().from(ebayListings).where(eq(ebayListings.id, a.listingId));
    expect(after!.ebayListingId).toBe(before!.ebayListingId);
    expect(r.fake.activeListings()).toHaveLength(1);
    expect(r.fake.callsTo('publishOffer')).toHaveLength(0);
    expect([...r.fake.offers.values()].filter((o) => o.sku === a.sku)).toHaveLength(1);
  });
});

