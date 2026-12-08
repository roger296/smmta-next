/**
 * Section 11 bug bash: each bug found reading the whole branch, as a test
 * written before its fix.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { channelDeliveryCosts, customerOrders, ebayListingItems, ebayListings, ebayOrderLinks, orderLines, supplierProducts, suppliers } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { DropshipSupplierService } from '../suppliers/supplier-dropship.service.js';
import { evaluateChannel } from './evaluate.service.js';
import { loadEbayChannel, patchChannelConfig } from './ebay-channels.js';
import { importEbayOrder } from './order-import.service.js';
import { publishListing } from './publish.service.js';
import { processPushes, reconcile } from './stock-sync.service.js';
import { makeListingRig, withEnv, type ListingRig } from './testing.js';

const COMPANY = getSingletonCompanyId();
let r: ListingRig;
let restore: () => void;
const madeSuppliers: string[] = [];

beforeEach(async () => {
  r = await makeListingRig();
  restore = withEnv({ EBAY_LISTING_MODE: 'live', EBAY_STOCK_PUSH_ENABLED: 'true', EBAY_ORDER_IMPORT_ENABLED: 'true' });
});
afterEach(async () => {
  restore();
  const db = getDb();
  const links = await db.select().from(ebayOrderLinks).where(eq(ebayOrderLinks.channelId, r.channelId));
  const ids = links.map((l) => l.orderId);
  if (ids.length) {
    await db.delete(ebayOrderLinks).where(inArray(ebayOrderLinks.orderId, ids));
    await db.execute(sql`DELETE FROM order_notes WHERE order_id = ANY(${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)})`);
    await db.execute(sql`DELETE FROM order_holds WHERE order_id = ANY(${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)})`);
    await db.execute(sql`UPDATE stock_items SET status = 'IN_STOCK', sales_order_id = NULL WHERE sales_order_id = ANY(${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)})`);
    await db.delete(orderLines).where(inArray(orderLines.orderId, ids));
    await db.delete(customerOrders).where(inArray(customerOrders.id, ids));
  }
  await db.delete(ebayListingItems).where(eq(ebayListingItems.channelId, r.channelId));
  await db.delete(ebayListings).where(eq(ebayListings.channelId, r.channelId));
  await db.delete(channelDeliveryCosts).where(eq(channelDeliveryCosts.channelId, r.channelId));
  for (const s of madeSuppliers.splice(0)) {
    await db.delete(supplierProducts).where(eq(supplierProducts.supplierId, s));
    await db.delete(suppliers).where(eq(suppliers.id, s));
  }
  await r.cleanupListing();
});

/** A drop-ship product listed for real in the fake. */
async function dropshipListed() {
  const db = getDb();
  const p = await r.product({ stock: 0, attributes: { size: 'L' } });
  const [s] = await db
    .insert(suppliers)
    .values({ companyId: COMPANY, name: `BB ${r.run}`, slug: `bb-${r.run}-${randomUUID().slice(0, 4)}`, connectorKind: 'STUB', apiBaseUrl: 'https://stub.invalid/', apiKeyEnc: new DropshipSupplierService().encryptApiKey('k'), isDropshipActive: true, stockBuffer: 0 })
    .returning();
  madeSuppliers.push(s!.id);
  await db.insert(supplierProducts).values({ companyId: COMPANY, productId: p, supplierId: s!.id, supplierSku: `S-${p.slice(0, 6)}`, costGbp: '5.00', lastKnownStock: 40, lastPolledAt: new Date() });
  await db.insert(channelDeliveryCosts).values({ companyId: COMPANY, channelId: r.channelId, destination: 'GB', currency: 'GBP', kind: 'supplier', supplierId: s!.id, cost: '4.50', fulfilmentPolicyId: 'fp-sup', policyHash: 'x' });
  const ch = await loadEbayChannel(r.channelId);
  const keys = (ch.channel.config?.locationKeys ?? { warehouse: {}, supplier: {} }) as { warehouse: Record<string, string>; supplier: Record<string, string> };
  await patchChannelConfig(r.channelId, { locationKeys: { ...keys, supplier: { ...keys.supplier, [s!.id]: `sup-${r.run}` } } });
  await r.include('product', p);
  await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
  const [l] = await db.select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
  expect(await publishListing(l!.id), JSON.stringify(l?.notReadyReasons)).toBe('published');
  const [item] = await db.select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
  return { productId: p, sku: item!.sku, itemId: item!.id };
}

describe('bug bash', () => {
  it('an eBay sale of a drop-ship product is put back on the next reconcile (eBay lowered its own quantity)', async () => {
    const { sku, itemId } = await dropshipListed();
    expect(r.fake.quantityOf(sku)).toBe(10);
    const order = r.fake.buy(sku, 2, { orderId: `27-bb-${r.run}` });
    expect(r.fake.quantityOf(sku)).toBe(8);
    expect((await importEbayOrder(r.channelId, order.orderId)).status).toBe('imported');
    // What eBay shows is now unknown to us, so the next push sends our figure.
    const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.id, itemId));
    expect(item!.lastPushedQty).toBeNull();
    await reconcile(r.channelId);
    expect(r.fake.quantityOf(sku)).toBe(10);
  });
});

describe('bug bash (2)', () => {
  it('our push landing between an eBay sale and its import does not leave eBay showing too many', async () => {
    const p = await r.product({ stock: 6, attributes: { size: 'L' } });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
    await publishListing(l!.id);
    const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
    await r.setStock(p, 2);
    const order = r.fake.buy(item!.sku, 1, { orderId: `27-bb2-${r.run}` }); // eBay: 6 → 5
    await reconcile(r.channelId); // our push of 2 lands before the import, undoing eBay's own decrease
    expect(r.fake.quantityOf(item!.sku)).toBe(2);
    await importEbayOrder(r.channelId, order.orderId); // one unit allocated: 1 free
    await processPushes(r.channelId); // the immediate push after the allocation
    expect(r.fake.quantityOf(item!.sku)).toBe(1);
  });
});

describe('regression (section 10, fix 2)', () => {
  it('one replayed notification whose handler throws does not stop the rest of the replay', async () => {
    const { registerNotificationHandler, unregisterNotificationHandler, replayWaiting } = await import('./inbox.js');
    const { ebayNotifications } = await import('../../db/schema/index.js');
    const topic = `TEST_TOPIC_${r.run}`;
    const seen: string[] = [];
    registerNotificationHandler(topic, {
      needsOrderImport: false,
      handle: async (row) => {
        seen.push(row.notificationId);
        if (row.notificationId.endsWith('-bad')) throw new Error('handler blew up');
        return 'processed';
      },
    });
    try {
      for (const id of ['a-bad', 'b-good']) {
        await getDb().insert(ebayNotifications).values({ companyId: COMPANY, notificationId: `${r.run}-${id}`, topic, payload: {}, receivedAt: new Date(Date.now() + (id.startsWith('a') ? 0 : 1000)) });
      }
      const counts = await replayWaiting(topic);
      expect(counts).toEqual({ failed: 1, processed: 1 });
      expect(seen).toEqual([`${r.run}-a-bad`, `${r.run}-b-good`]);
    } finally {
      unregisterNotificationHandler(topic);
      await getDb().delete(ebayNotifications).where(eq(ebayNotifications.topic, topic));
    }
  });
});

describe('bug bash: sync log and alerts', () => {
  const call = (key: string) => ({ api: 'fulfillment' as const, entityType: 'test', entityId: key, operation: 'createShippingFulfillment', key, request: {} });

  it('a wrong-shaped reply to a change is an unknown outcome, not a failure (the change may have happened)', async () => {
    const { runLogged, findLogged } = await import('./sync-log.js');
    const { EbayMalformedReplyError } = await import('../../integrations/ebay/index.js');
    const key = `bb:${randomUUID()}`;
    await expect(runLogged(call(key), async () => { throw new EbayMalformedReplyError('fulfillment', 'no id'); })).rejects.toThrow();
    expect((await findLogged(key))!.status).toBe('ambiguous');
  });

  it('dry-run leaves an unknown-outcome row alone, so going live again reconciles first', async () => {
    const { runLogged, findLogged } = await import('./sync-log.js');
    const { EbayAmbiguousError } = await import('../../integrations/ebay/index.js');
    const key = `bb:${randomUUID()}`;
    await expect(runLogged(call(key), async () => { throw new EbayAmbiguousError('fulfillment', 'timeout'); })).rejects.toThrow();
    await runLogged(call(key), async () => 'x', { mode: 'dry-run' });
    expect((await findLogged(key))!.status).toBe('ambiguous');
  });

  it('raising an alert again with a higher severity raises its severity', async () => {
    const { raiseAlert } = await import('./alerts.js');
    const { ebayAlerts } = await import('../../db/schema/index.js');
    const causeKey = `bb-sev:${r.run}`;
    await raiseAlert({ kind: 'token_expiring', causeKey, severity: 'warning', message: 'soon' });
    await raiseAlert({ kind: 'token_expiring', causeKey, severity: 'urgent', message: 'very soon' });
    const [row] = await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, causeKey));
    expect(row!.severity).toBe('urgent');
    await getDb().delete(ebayAlerts).where(eq(ebayAlerts.causeKey, causeKey));
  });
});

describe('bug bash: inbox', () => {
  it('two workers processing the same notification at once run its handler once', async () => {
    const { registerNotificationHandler, unregisterNotificationHandler, processNotification } = await import('./inbox.js');
    const { ebayNotifications } = await import('../../db/schema/index.js');
    const topic = `TEST_CLAIM_${r.run}`;
    let runs = 0;
    registerNotificationHandler(topic, { needsOrderImport: false, handle: async () => { runs++; await new Promise((res) => setTimeout(res, 100)); return 'processed'; } });
    try {
      const [row] = await getDb().insert(ebayNotifications).values({ companyId: COMPANY, notificationId: `${r.run}-claim`, topic, payload: {} }).returning();
      const outs = await Promise.all([processNotification(row!.id), processNotification(row!.id)]);
      expect(runs).toBe(1);
      expect(outs.sort()).toEqual(['already_done', 'processed']);
    } finally {
      unregisterNotificationHandler(topic);
      await getDb().delete(ebayNotifications).where(eq(ebayNotifications.topic, topic));
    }
  });
});

describe('bug bash: listings', () => {
  it('content changed and then changed back is sent back to eBay', async () => {
    const { products } = await import('../../db/schema/index.js');
    const p = await r.product({ stock: 5, attributes: { size: 'L' }, name: `Revert hoodie ${r.run}` });
    await r.include('product', p);
    const cycle = async () => {
      await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
      const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
      if (l!.status === 'queued') await publishListing(l!.id);
      const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
      return r.fake.inventoryItems.get(item!.sku)!.product!.title;
    };
    expect(await cycle()).toContain(`Revert hoodie ${r.run}`);
    await getDb().update(products).set({ name: `Edited hoodie ${r.run}`, updatedAt: new Date() }).where(eq(products.id, p));
    expect(await cycle()).toContain(`Edited hoodie ${r.run}`);
    await getDb().update(products).set({ name: `Revert hoodie ${r.run}`, updatedAt: new Date() }).where(eq(products.id, p));
    expect(await cycle()).toContain(`Revert hoodie ${r.run}`);
  });
});

describe('bug bash: ending after an unknown publish', () => {
  it('a listing whose publish had an unknown outcome is withdrawn on eBay when it ends', async () => {
    const p = await r.product({ stock: 5, attributes: { size: 'L' } });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
    r.fake.inject('publishOffer', { kind: 'apply-then-timeout' });
    await publishListing(l!.id).catch(() => {});
    expect(r.fake.activeListings()).toHaveLength(1); // eBay did publish
    await r.include('product', p, 'exclude');
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    expect(await publishListing(l!.id)).toBe('ended');
    expect(r.fake.activeListings()).toHaveLength(0);
  });
});

describe('bug bash: rules and bulk actions', () => {
  it('a drop-ship rule with no snapshot age of its own uses the channel setting', async () => {
    const { channelListingRules } = await import('../../db/schema/index.js');
    const { loadEngineContext } = await import('./listing-context.js');
    await getDb().update(channelListingRules).set({ maxSnapshotAgeHours: null }).where(and(eq(channelListingRules.channelId, r.channelId), eq(channelListingRules.source, 'supplier')));
    const ctx = await loadEngineContext(await loadEbayChannel(r.channelId));
    expect(ctx.rules.find((x) => x.source === 'supplier')!.maxSnapshotAgeHours).toBe(12);
  });

  it('bulk List now skips the rules, as the product page’s List now does', async () => {
    const { bulkAction } = await import('./listing.routes.js');
    const p = await r.product({ stock: 1, attributes: { size: 'L' } }); // below the warehouse rule
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const [l] = await getDb().insert(ebayListings).values({ companyId: COMPANY, channelId: r.channelId, kind: 'single', productId: p, status: 'not_eligible' }).onConflictDoNothing().returning();
    const id = l?.id ?? (await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p))))[0]!.id;
    const out = await bulkAction(await loadEbayChannel(r.channelId), 'list-now', [id]);
    expect(out.outcomes).toMatchObject({ published: 1 });
  });
});

describe('bug bash: cancellations', () => {
  it('a cancelled order that was held part-allocated releases its units', async () => {
    const { stockItems } = await import('../../db/schema/index.js');
    const { checkCancellation } = await import('./cancellation.service.js');
    const p = await r.product({ stock: 5, attributes: { size: 'L' } });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
    await publishListing(l!.id);
    const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
    const order = r.fake.buy(item!.sku, 3, { orderId: `27-bbcx-${r.run}` });
    await r.setStock(p, 1); // only one left by the time it is imported
    const out = await importEbayOrder(r.channelId, order.orderId);
    const orderId = (out as { orderId: string }).orderId;
    const [o] = await getDb().select().from(customerOrders).where(eq(customerOrders.id, orderId));
    expect(o!.status).not.toBe('ALLOCATED');
    expect(await getDb().select().from(stockItems).where(and(eq(stockItems.salesOrderId, orderId), eq(stockItems.status, 'ALLOCATED')))).toHaveLength(1);
    const cx = r.fake.requestCancellation(order.orderId);
    r.fake.closeCancellation(cx.cancellationId, 'COMPLETED');
    await checkCancellation(r.channelId, order.orderId);
    expect(await getDb().select().from(stockItems).where(and(eq(stockItems.salesOrderId, orderId), eq(stockItems.status, 'ALLOCATED')))).toHaveLength(0);
  });
});

describe('bug bash: stock marks', () => {
  it('a sale marked while a push pass is sending is not lost', async () => {
    const { markForPush } = await import('./stock-sync.service.js');
    const { vi } = await import('vitest');
    const p = await r.product({ stock: 6, attributes: { size: 'L' } });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
    await publishListing(l!.id);
    const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
    await r.setStock(p, 4);
    await markForPush([p]);
    const original = r.fake.listing.bulkUpdatePriceQuantity.bind(r.fake.listing);
    let once = true;
    const spy = vi.spyOn(r.fake.listing, 'bulkUpdatePriceQuantity').mockImplementation(async (ctx, reqs) => {
      const out = await original(ctx, reqs);
      if (once) {
        once = false;
        await new Promise((res) => setTimeout(res, 20));
        await r.setStock(p, 2); // a second sale commits mid-pass
        await markForPush([p]);
      }
      return out;
    });
    try {
      await processPushes(r.channelId);
    } finally {
      spy.mockRestore();
    }
    // The same run's next pass finds the later mark and sends it.
    expect(r.fake.quantityOf(item!.sku)).toBe(2);
  });
});

describe('bug bash: nightly check', () => {
  it('a sale while the nightly check reads eBay is not undone by its correction', async () => {
    const { driftCheck } = await import('./stock-sync.service.js');
    const { vi } = await import('vitest');
    const p = await r.product({ stock: 6, attributes: { size: 'L' } });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
    await publishListing(l!.id);
    const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
    r.fake.inventoryItems.get(item!.sku)!.availability = { shipToLocationAvailability: { quantity: 9 } }; // a difference to correct
    const original = r.fake.listing.getOffers.bind(r.fake.listing);
    const spy = vi.spyOn(r.fake.listing, 'getOffers').mockImplementation(async (ctx, sku) => {
      await r.setStock(p, 0); // the last units sell while the check is reading eBay
      return original(ctx, sku);
    });
    try {
      await driftCheck(r.channelId);
    } finally {
      spy.mockRestore();
    }
    expect(r.fake.quantityOf(item!.sku)).toBe(0);
  });
});
