/**
 * Section 11 bug bash: each bug found reading the whole branch, as a test
 * written before its fix.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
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
