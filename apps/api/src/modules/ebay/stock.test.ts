/**
 * Section 6: the quantity formula, stock.level_changed from the paths that
 * lower stock, the immediate push, the reconcile, the revision counter, the
 * drift check, the switches and rate limits.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, desc, eq, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { domainEvents, ebayListingItems, ebayListings, productChannels, products } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { StockItemService } from '../products/stock-item.service.js';
import { ReservationService } from '../storefront/reservation.service.js';
import { ebayQuantity } from './quantity.js';
import { evaluateChannel } from './evaluate.service.js';
import { publishListing } from './publish.service.js';
import { loadEbayChannel, setPaused } from './ebay-channels.js';
import { driftCheck, handleStockLevelChanged, markForPush, processPushes, reconcile, siteDay } from './stock-sync.service.js';
import { makeListingRig, withEnv, type ListingRig } from './testing.js';

const COMPANY = getSingletonCompanyId();

describe('the quantity formula', () => {
  const q = (warehouseFreeStock: number, supplierFreeStock: number, over: Partial<Parameters<typeof ebayQuantity>[0]> = {}) =>
    ebayQuantity({ warehouseFreeStock, supplierFreeStock, cap: 10, warehouseBuffer: 0, dropshipBuffer: 2, ...over });
  it.each([
    ['warehouse under the cap', 3, 0, {}, 3],
    ['warehouse over the cap', 50, 0, {}, 10],
    ['supplier, less its buffer', 0, 7, {}, 5],
    ['supplier over the cap', 0, 400, {}, 10],
    ['warehouse first, never summed with supplier', 2, 400, {}, 2],
    ['warehouse buffer', 5, 0, { warehouseBuffer: 2 }, 3],
    ['buffer larger than stock', 1, 0, { warehouseBuffer: 3 }, 0],
    ['zero stock', 0, 0, {}, 0],
    ['negative free stock', -2, -5, {}, 0],
    ['cap of zero', 9, 0, { cap: 0 }, 0],
    ['supplier at exactly its buffer', 0, 2, {}, 0],
  ] as const)('%s', (_n, w, s, over, expected) => {
    expect(q(w, s, over)).toBe(expected);
  });
});

let r: ListingRig;
let restore: () => void;

beforeEach(async () => {
  r = await makeListingRig();
  restore = withEnv({ EBAY_LISTING_MODE: 'live', EBAY_STOCK_PUSH_ENABLED: 'true' });
});
afterEach(async () => {
  vi.useRealTimers();
  restore();
  await r.cleanupListing();
});

async function listed(stock: number, opts: Parameters<ListingRig['product']>[0] = {}) {
  const p = await r.product({ stock, ...opts });
  await r.include('product', p);
  await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
  const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
  expect(await publishListing(l!.id)).toBe('published');
  const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
  return { productId: p, listingId: l!.id, sku: item!.sku };
}

async function lastStockEvent(productId: string) {
  const rows = await getDb()
    .select()
    .from(domainEvents)
    .where(and(eq(domainEvents.eventType, 'stock.level_changed'), sql`${domainEvents.payload}->'productIds' ? ${productId}`))
    .orderBy(desc(domainEvents.createdAt));
  return rows;
}

describe('stock.level_changed from the paths that lower stock', () => {
  it('a product with nothing on eBay writes no event at all', async () => {
    const p = await r.product({ stock: 3 });
    await new StockItemService().allocateToOrder(COMPANY, randomUUID(), p, r.warehouseId, 1);
    await new ReservationService().createReservation(COMPANY, { items: [{ productId: p, quantity: 1 }], ttlSeconds: 600 });
    expect(await lastStockEvent(p)).toHaveLength(0);
  });

  it('a checkout reservation emits once, and nothing when it rolls back', async () => {
    const { productId: p } = await listed(3);
    const svc = new ReservationService();
    const res = await svc.createReservation(COMPANY, { items: [{ productId: p, quantity: 2 }], ttlSeconds: 600 });
    expect(await lastStockEvent(p)).toHaveLength(1);
    expect((await lastStockEvent(p))[0]!.payload).toMatchObject({ reason: 'reservation' });
    await expect(svc.createReservation(COMPANY, { items: [{ productId: p, quantity: 5 }], ttlSeconds: 600 })).rejects.toThrow();
    expect(await lastStockEvent(p)).toHaveLength(1);
    await svc.releaseReservation(res.reservationId, COMPANY);
  });

  it('an allocation emits once', async () => {
    const { productId: p } = await listed(3);
    const out = await new StockItemService().allocateToOrder(COMPANY, randomUUID(), p, r.warehouseId, 2);
    expect(out.allocated).toBe(2);
    expect(await lastStockEvent(p)).toHaveLength(1);
  });

  it('a write-off emits once, and nothing when it is refused', async () => {
    const { productId: p } = await listed(3);
    const svc = new StockItemService();
    await svc.adjust(COMPANY, 'user', { productId: p, warehouseId: r.warehouseId, type: 'REMOVE', quantity: 1, valuePerUnit: 0, reason: 'damaged' } as never);
    expect(await lastStockEvent(p)).toHaveLength(1);
    await expect(svc.adjust(COMPANY, 'user', { productId: p, warehouseId: r.warehouseId, type: 'REMOVE', quantity: 50, valuePerUnit: 0, reason: 'x' } as never)).rejects.toThrow();
    expect(await lastStockEvent(p)).toHaveLength(1);
  });
});

describe('the immediate push', () => {
  it('after an allocation takes the last unit, eBay shows zero after one job cycle', async () => {
    const { productId, sku, listingId } = await listed(3);
    expect(r.fake.quantityOf(sku)).toBe(3);
    await new StockItemService().allocateToOrder(COMPANY, randomUUID(), productId, r.warehouseId, 3);
    const [ev] = await lastStockEvent(productId);
    await handleStockLevelChanged(ev!.payload as { productIds: string[]; reason: string });
    expect(r.fake.quantityOf(sku)).toBe(0);
    const [l] = await getDb().select().from(ebayListings).where(eq(ebayListings.id, listingId));
    expect(l!.status).toBe('out_of_stock');
    // The listing stays live, and returns to Active when stock does.
    expect(r.fake.activeListings()).toHaveLength(1);
    await r.setStock(productId, 4);
    await reconcile(r.channelId);
    expect(r.fake.quantityOf(sku)).toBe(4);
    expect((await getDb().select().from(ebayListings).where(eq(ebayListings.id, listingId)))[0]!.status).toBe('active');
  });

  it('an increase is not pushed immediately, and is pushed by the next reconcile', async () => {
    const { productId, sku } = await listed(3);
    await r.setStock(productId, 6);
    await markForPush([productId]);
    r.fake.resetCalls();
    await processPushes(r.channelId);
    expect(r.fake.callsTo('bulkUpdatePriceQuantity')).toHaveLength(0);
    expect(r.fake.quantityOf(sku)).toBe(3);
    await reconcile(r.channelId);
    expect(r.fake.quantityOf(sku)).toBe(6);
  });

  it('twenty changes to one listing inside 60 seconds produce one pass', async () => {
    const { productId } = await listed(5);
    r.fake.resetCalls();
    await r.setStock(productId, 2);
    for (let i = 0; i < 20; i++) {
      await markForPush([productId]);
      await processPushes(r.channelId);
    }
    expect(r.fake.callsTo('bulkUpdatePriceQuantity')).toHaveLength(1);
  });

  it('two pushes for one SKU do not overlap', async () => {
    const { productId } = await listed(5);
    await r.setStock(productId, 1);
    await markForPush([productId]);
    r.fake.resetCalls();
    await Promise.all([processPushes(r.channelId), processPushes(r.channelId), reconcile(r.channelId)]);
    expect(r.fake.callsTo('bulkUpdatePriceQuantity')).toHaveLength(1);
  });
});

describe('the reconcile', () => {
  it('a second reconcile with nothing changed makes zero calls', async () => {
    const { productId } = await listed(3);
    await r.setStock(productId, 7);
    await reconcile(r.channelId);
    r.fake.resetCalls();
    const out = await reconcile(r.channelId);
    expect(out.calls).toBe(0);
    expect(r.fake.calls).toHaveLength(0);
  });

  it('a price change reaches eBay on the next reconcile, and at once with Sync now', async () => {
    const { productId, sku, listingId } = await listed(3, { price: '19.99' });
    const offerPrice = () => [...r.fake.offers.values()].find((o) => o.sku === sku)!.pricingSummary?.price.value;
    await getDb().update(products).set({ minSellingPrice: '17.50' }).where(eq(products.id, productId));
    await reconcile(r.channelId);
    expect(offerPrice()).toBe('17.50');
    await getDb().insert(productChannels).values({ productId, channelId: r.channelId, isOffered: true, priceOverrideGbp: '16.00' });
    await reconcile(r.channelId, { listingIds: [listingId] }); // what "Sync now" calls
    expect(offerPrice()).toBe('16.00');
    await getDb().delete(productChannels).where(eq(productChannels.productId, productId));
  });

  it('above the revision limit an increase waits and a decrease goes; the counter resets at midnight', async () => {
    const { productId, sku, listingId } = await listed(5);
    const today = siteDay(new Date(), 'Europe/London');
    await getDb().update(ebayListings).set({ revisionsToday: 200, revisionsDay: today }).where(eq(ebayListings.id, listingId));
    await r.setStock(productId, 8);
    const up = await reconcile(r.channelId);
    expect(up.waitingForTomorrow).toBe(1);
    expect(r.fake.quantityOf(sku)).toBe(5);
    await r.setStock(productId, 2);
    await reconcile(r.channelId);
    expect(r.fake.quantityOf(sku)).toBe(2);
    // The next day in the site's time zone the counter starts again.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 86_400_000));
    await r.setStock(productId, 8);
    await reconcile(r.channelId);
    expect(r.fake.quantityOf(sku)).toBe(8);
    const [l] = await getDb().select().from(ebayListings).where(eq(ebayListings.id, listingId));
    expect(l!.revisionsToday).toBe(1);
  });
});

describe('the drift check', () => {
  it('corrects and reports a quantity changed behind our back; finds nothing otherwise', async () => {
    const { sku } = await listed(4);
    const clean = await driftCheck(r.channelId);
    expect(clean.differences).toEqual([]);
    r.fake.inventoryItems.get(sku)!.availability = { shipToLocationAvailability: { quantity: 9 } };
    const report = await driftCheck(r.channelId);
    expect(report.differences).toEqual([{ sku, field: 'quantity', ebay: 9, ours: 4 }]);
    expect(report.corrected).toBe(1);
    expect(r.fake.quantityOf(sku)).toBe(4);
    const ch = await loadEbayChannel(r.channelId);
    expect((ch.channel.config?.driftReport as { differences: unknown[] }).differences).toHaveLength(1);
  });
});

describe('switches and limits', () => {
  it('EBAY_STOCK_PUSH_ENABLED=false and Pause each stop every push', async () => {
    const { productId } = await listed(5);
    await r.setStock(productId, 1);
    await markForPush([productId]);
    r.fake.resetCalls();
    restore();
    restore = withEnv({ EBAY_LISTING_MODE: 'live', EBAY_STOCK_PUSH_ENABLED: 'false' });
    expect((await processPushes(r.channelId)).refused).toMatch(/EBAY_STOCK_PUSH_ENABLED/);
    expect((await reconcile(r.channelId)).refused).toBeTruthy();
    expect((await driftCheck(r.channelId)).refused).toBeTruthy();
    restore();
    restore = withEnv({ EBAY_LISTING_MODE: 'live', EBAY_STOCK_PUSH_ENABLED: 'true' });
    await setPaused(r.channelId, true);
    expect((await processPushes(r.channelId)).refused).toMatch(/paused/);
    expect((await reconcile(r.channelId)).refused).toMatch(/paused/);
    expect(r.fake.calls).toHaveLength(0);
  });

  it('a rate-limit reply pauses the queue, which resumes after the reset time', async () => {
    const { productId, sku } = await listed(5);
    await r.setStock(productId, 1);
    await markForPush([productId]);
    r.fake.inject('bulkUpdatePriceQuantity', { kind: 'rate-limit', resetInMs: 60_000 });
    const first = await processPushes(r.channelId);
    expect(first.rateLimitedUntil).toBeTruthy();
    expect(r.fake.quantityOf(sku)).toBe(5);
    // Still paused: nothing is sent, the mark stays.
    await markForPush([productId]);
    const calls = r.fake.callsTo('bulkUpdatePriceQuantity').length;
    expect((await processPushes(r.channelId)).rateLimitedUntil).toBeTruthy();
    expect(r.fake.callsTo('bulkUpdatePriceQuantity').length).toBe(calls);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 61_000));
    await processPushes(r.channelId);
    expect(r.fake.quantityOf(sku)).toBe(1);
  });
});

import { runSupplierPoll } from '../../workers/supplier-poll.worker.js';
import { registerStubConnectorForTests, resetRegistryCacheForTests } from '../../integrations/suppliers/registry.js';
import { supplierPollLog, supplierProducts, suppliers } from '../../db/schema/index.js';
import { DropshipSupplierService } from '../suppliers/supplier-dropship.service.js';
import type { SupplierConnector } from '../../integrations/suppliers/types.js';

describe('a supplier poll', () => {
  it('emits stock.level_changed for the products whose supplier stock changed, and only those', async () => {
    const db = getDb();
    const { productId: changed } = await listed(3);
    const { productId: same } = await listed(3);
    const [sup] = await db
      .insert(suppliers)
      .values({ companyId: COMPANY, name: `Poll ${r.run}`, slug: `poll-${r.run}`, connectorKind: 'STUB', apiBaseUrl: 'https://stub.invalid/', apiKeyEnc: new DropshipSupplierService().encryptApiKey('k'), apiAuthScheme: 'bearer', isDropshipActive: true, pollIntervalMinutes: 60 })
      .returning();
    const stock = new Map([[`S-${r.run}-1`, 30], [`S-${r.run}-2`, 12]]);
    const stub = {
      getStockAndPrice: async (skus: string[]) => skus.map((s) => ({ supplierSku: s, stockQty: stock.get(s) ?? null, costGbp: 5 })),
      placeOrder: async () => ({ orderRef: 'X', status: 'ACCEPTED' as const }),
      getOrderStatus: async () => ({ orderRef: 'X', status: 'PLACED' }),
      cancelOrder: async () => ({ ok: true }),
    } as unknown as SupplierConnector;
    registerStubConnectorForTests(sup!.id, stub);
    await db.insert(supplierProducts).values([
      { companyId: COMPANY, productId: changed, supplierId: sup!.id, supplierSku: `S-${r.run}-1`, costGbp: '5.00', lastKnownStock: 20 },
      { companyId: COMPANY, productId: same, supplierId: sup!.id, supplierSku: `S-${r.run}-2`, costGbp: '5.00', lastKnownStock: 12 },
    ]);
    try {
      await runSupplierPoll({ onlySupplierId: sup!.id, ignoreCadence: true });
      const events = await lastStockEvent(changed);
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toMatchObject({ reason: 'supplier_poll' });
      expect(await lastStockEvent(same)).toHaveLength(0);
      // A second poll that finds the same figures says nothing.
      await runSupplierPoll({ onlySupplierId: sup!.id, ignoreCadence: true });
      expect(await lastStockEvent(changed)).toHaveLength(1);
    } finally {
      resetRegistryCacheForTests();
      await db.delete(supplierProducts).where(eq(supplierProducts.supplierId, sup!.id));
      await db.delete(supplierPollLog).where(eq(supplierPollLog.supplierId, sup!.id));
      await db.delete(suppliers).where(eq(suppliers.id, sup!.id));
    }
  });
});

import { productGroups } from '../../db/schema/index.js';

describe('revisions on a variation listing', () => {
  it('count each variation updated, not each call', async () => {
    const db = getDb();
    const [g] = await db.insert(productGroups).values({ companyId: COMPANY, name: `Rev group ${r.run}`, slug: `rev-${r.run}`, longDescription: 'x', attributeAxes: ['size', 'colour'] }).returning();
    try {
      const ids = [
        await r.product({ groupId: g!.id, stock: 5, attributes: { size: 'S', colour: 'Red' } }),
        await r.product({ groupId: g!.id, stock: 5, attributes: { size: 'M', colour: 'Red' } }),
        await r.product({ groupId: g!.id, stock: 5, attributes: { size: 'L', colour: 'Red' } }),
      ];
      await r.include('group', g!.id);
      await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: ids });
      const [l] = await db.select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.groupId, g!.id)));
      expect(await publishListing(l!.id)).toBe('published');
      const before = (await db.select().from(ebayListings).where(eq(ebayListings.id, l!.id)))[0]!.revisionsToday;
      for (const id of ids) await r.setStock(id, 2);
      r.fake.resetCalls();
      await reconcile(r.channelId);
      expect(r.fake.callsTo('bulkUpdatePriceQuantity')).toHaveLength(1);
      const after = (await db.select().from(ebayListings).where(eq(ebayListings.id, l!.id)))[0]!.revisionsToday;
      expect(after - before).toBe(3);
    } finally {
      await db.delete(ebayListingItems).where(eq(ebayListingItems.channelId, r.channelId));
      await db.delete(ebayListings).where(eq(ebayListings.channelId, r.channelId));
      await db.update(products).set({ groupId: null }).where(eq(products.groupId, g!.id));
      await db.delete(productGroups).where(eq(productGroups.id, g!.id));
    }
  });
});
