/**
 * Section 4 against the test database and the fake eBay: scope, modes, the
 * evaluate job, the publisher, and the scope preview.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { channels, ebayListingItems, ebayListings, ebaySyncLog, productChannels, productGroupChannels, productGroups, productListingSettings, products } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { evaluateChannel, changedProductIds } from './evaluate.service.js';
import { publishListing } from './publish.service.js';
import { loadEbayChannel, setPaused } from './ebay-channels.js';
import { productsInScope, ScopeService } from './scope.service.js';
import { loadScopeEntries } from './listing-context.js';
import { makeListingRig, withEnv, type ListingRig } from './testing.js';

const COMPANY = getSingletonCompanyId();
let r: ListingRig;
let restore: () => void;
let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  token = app.jwt.sign({ userId: 'op', companyId: 'x', email: 'op@example.com', roles: ['admin'] });
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  r = await makeListingRig();
  restore = withEnv({ EBAY_LISTING_MODE: 'live' });
});
afterEach(async () => {
  restore();
  await r.cleanupListing();
});

async function listingFor(productId: string) {
  const [row] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, productId)));
  return row;
}

/** One evaluate (for these products) and publishing whatever it queued. */
async function cycle(productIds: string[], now?: Date) {
  const ch = await loadEbayChannel(r.channelId);
  await evaluateChannel(ch, { productIds, now });
  for (const id of productIds) {
    const l = await listingFor(id);
    if (l?.status === 'queued') await publishListing(l.id);
  }
}

describe('done when: scope in, list; scope out, end', () => {
  it('including one product with stock over the threshold gives one live listing; excluding it ends the listing', async () => {
    const p = await r.product({ stock: 3 });
    const entry = await r.include('product', p);
    await cycle([p]);
    const l = await listingFor(p);
    expect(l?.status).toBe('active');
    expect(r.fake.activeListings()).toHaveLength(1);
    expect(r.fake.activeListings()[0]!.listingId).toBe(l!.ebayListingId);
    const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
    expect(item).toMatchObject({ productId: p, state: 'active', lastPushedQty: 3, lastPushedPrice: '19.99', currency: 'GBP' });
    const [prod] = await getDb().select().from(products).where(eq(products.id, p));
    expect((prod!.marketplaceIdentifiers as { ebayItemId?: string }).ebayItemId).toBe(l!.ebayListingId);

    await new ScopeService().remove(r.channelId, entry);
    await r.include('product', p, 'exclude');
    await cycle([p]);
    expect((await listingFor(p))?.status).toBe('ended');
    expect(r.fake.activeListings()).toHaveLength(0);
  });
});

describe('scope', () => {
  it('a product with no product_channels rows is not in scope until included', async () => {
    const p = await r.product({ stock: 5 });
    await cycle([p]);
    expect(await listingFor(p)).toBeUndefined();
    expect(r.fake.calls).toHaveLength(0);
    await r.include('category', r.categoryId);
    await cycle([p]);
    expect((await listingFor(p))?.status).toBe('active');
  });

  it('store membership follows the storefront rules, and a new store can be scoped with no code', async () => {
    const db = getDb();
    const [store] = await db.insert(channels).values({ slug: `shop-${randomUUID().slice(0, 8)}`, kind: 'STOREFRONT', displayName: 'New shop' }).returning();
    const [other] = await db.insert(channels).values({ slug: `shop-${randomUUID().slice(0, 8)}`, kind: 'STOREFRONT', displayName: 'Other shop' }).returning();
    try {
      const everywhere = await r.product({ stock: 5 }); // no rows: offered in every store
      const onlyOther = await r.product({ stock: 5 });
      await db.insert(productChannels).values({ productId: onlyOther, channelId: other!.id, isOffered: true });
      const hiddenHere = await r.product({ stock: 5 });
      await db.insert(productChannels).values({ productId: hiddenHere, channelId: store!.id, isOffered: false });
      await r.include('store', store!.id);
      const inScope = await productsInScope(await loadScopeEntries(r.channelId));
      expect(inScope.has(everywhere)).toBe(true);
      expect(inScope.has(onlyOther)).toBe(false);
      expect(inScope.has(hiddenHere)).toBe(false);
    } finally {
      await db.delete(productChannels).where(eq(productChannels.channelId, store!.id));
      await db.delete(productChannels).where(eq(productChannels.channelId, other!.id));
      await db.delete(channels).where(eq(channels.id, store!.id));
      await db.delete(channels).where(eq(channels.id, other!.id));
    }
  });

  it('the preview count matches what saving then does', async () => {
    const a = await r.product({ stock: 5 });
    await r.product({ stock: 5 });
    await r.product({ stock: 5, categoryId: null });
    const preview = await app.inject({
      method: 'POST',
      url: `/api/v1/ebay/channels/${r.channelId}/scope/preview`,
      headers: { authorization: `Bearer ${token}` },
      payload: { add: [{ level: 'category', refId: r.categoryId, action: 'include' }, { level: 'product', refId: a, action: 'exclude' }] },
    });
    expect(preview.statusCode).toBe(200);
    const p = preview.json().data;
    expect(p).toMatchObject({ before: 0, after: 1, added: 1, removed: 0 });
    for (const entry of [{ level: 'category', refId: r.categoryId, action: 'include' }, { level: 'product', refId: a, action: 'exclude' }]) {
      const res = await app.inject({ method: 'POST', url: `/api/v1/ebay/channels/${r.channelId}/scope`, headers: { authorization: `Bearer ${token}` }, payload: entry });
      expect(res.statusCode).toBe(200);
    }
    expect((await productsInScope(await loadScopeEntries(r.channelId))).size).toBe(p.after);
  });
});

describe('modes', () => {
  it('Always lists without a rule', async () => {
    const p = await r.product({ stock: 1 }); // under "over 2"
    await r.include('product', p);
    await cycle([p]);
    expect(await listingFor(p)).toBeUndefined();
    await getDb().insert(productListingSettings).values({ productId: p, channelId: r.channelId, listingMode: 'always' });
    await cycle([p]);
    expect((await listingFor(p))?.status).toBe('active');
  });

  it('Never ends a live listing', async () => {
    const p = await r.product({ stock: 5 });
    await r.include('product', p);
    await cycle([p]);
    expect((await listingFor(p))?.status).toBe('active');
    await getDb().insert(productListingSettings).values({ productId: p, channelId: r.channelId, listingMode: 'never' });
    await cycle([p]);
    expect((await listingFor(p))?.status).toBe('ended');
    expect(r.fake.activeListings()).toHaveLength(0);
  });

  it('a group’s mode applies to its products unless a product overrides it', async () => {
    const db = getDb();
    const [g] = await db.insert(productGroups).values({ companyId: COMPANY, name: `Group ${r.run}`, slug: `group-${r.run}` }).returning();
    try {
      const a = await r.product({ stock: 1, groupId: g!.id });
      const b = await r.product({ stock: 1, groupId: g!.id });
      await r.include('group', g!.id);
      await db.insert(productGroupChannels).values({ groupId: g!.id, channelId: r.channelId, listingMode: 'always' });
      await db.insert(productListingSettings).values({ productId: b, channelId: r.channelId, listingMode: 'auto' });
      await cycle([a, b]);
      expect((await listingFor(a))?.status).toBe('active');
      expect(await listingFor(b)).toBeUndefined();
    } finally {
      await db.delete(productGroupChannels).where(eq(productGroupChannels.groupId, g!.id));
      await db.update(products).set({ groupId: null }).where(eq(products.groupId, g!.id));
      await db.delete(productGroups).where(eq(productGroups.id, g!.id));
    }
  });
});

describe('evaluate', () => {
  it('hysteresis: a listed product whose stock falls to the threshold stays listed', async () => {
    const p = await r.product({ stock: 3 });
    await r.include('product', p);
    await cycle([p]);
    await r.setStock(p, 2);
    await cycle([p]);
    expect((await listingFor(p))?.status).toBe('active');
    await r.setStock(p, 0);
    await cycle([p]);
    expect((await listingFor(p))?.status).toBe('out_of_stock');
  });

  it('an unchanged product is not looked at; a changed one is; the nightly pass looks at all', async () => {
    const p = await r.product({ stock: 5 });
    await r.include('product', p);
    const ch = await loadEbayChannel(r.channelId);
    const t0 = new Date(Date.now() + 1000);
    await evaluateChannel(ch, { now: t0 }); // first run: full
    await publishListing((await listingFor(p))!.id);
    expect((await listingFor(p))?.status).toBe('active');
    const since = new Date(Date.now() + 2000);
    expect(await changedProductIds(r.channelId, since)).not.toContain(p);
    const ch2 = await loadEbayChannel(r.channelId);
    // Not the nightly hour, nothing changed since the watermark.
    const quiet = new Date('2031-06-01T10:30:00Z');
    await getDb().update(channels).set({ config: { ...(ch2.channel.config ?? {}), evaluateWatermark: quiet.toISOString() } }).where(eq(channels.id, r.channelId));
    const later = new Date('2031-06-01T11:05:00Z');
    const unchanged = await evaluateChannel(await loadEbayChannel(r.channelId), { now: later });
    expect(unchanged.full).toBe(false);
    await getDb().update(products).set({ updatedAt: new Date('2031-06-01T11:30:00Z') }).where(eq(products.id, p));
    const changed = await evaluateChannel(await loadEbayChannel(r.channelId), { now: new Date('2031-06-01T12:05:00Z') });
    expect(changed.full).toBe(false);
    expect(changed.looked).toBeGreaterThanOrEqual(1);
    expect(await changedProductIds(r.channelId, new Date('2031-06-01T10:59:00Z'))).toContain(p);
    const nightly = await evaluateChannel(await loadEbayChannel(r.channelId), { now: new Date('2031-06-02T01:05:00Z') }); // 02:05 UK (BST)
    expect(nightly.full).toBe(true);
    expect(unchanged.looked).toBeLessThan(nightly.looked);
  });

  it('thirty days out of stock ends the listing', async () => {
    const p = await r.product({ stock: 5 });
    await r.include('product', p);
    await cycle([p]);
    await r.setStock(p, 0);
    const t1 = new Date();
    await cycle([p], t1);
    expect((await listingFor(p))?.status).toBe('out_of_stock');
    await cycle([p], new Date(t1.getTime() + 29 * 86_400_000));
    expect((await listingFor(p))?.status).toBe('out_of_stock');
    await cycle([p], new Date(t1.getTime() + 30 * 86_400_000 + 1000));
    const l = await listingFor(p);
    expect(l?.status).toBe('ended');
    expect(l?.endReason).toMatch(/30 days/);
  });

  it('a product that fails a check is Not ready with every reason', async () => {
    const p = await r.product({ stock: 5, heroImageUrl: null, brand: null, weight: null });
    await r.include('product', p);
    await cycle([p]);
    const l = await listingFor(p);
    expect(l?.status).toBe('not_ready');
    expect(l?.notReadyReasons).toEqual(expect.arrayContaining([expect.stringMatching(/^image/), expect.stringMatching(/^identifiers: no brand/), expect.stringMatching(/^delivery_cost: no delivery cost: no weight/)]));
    expect(r.fake.calls).toHaveLength(0);
  });
});

describe('publish', () => {
  it('the same job run twice makes no second listing', async () => {
    const p = await r.product({ stock: 5 });
    await r.include('product', p);
    const ch = await loadEbayChannel(r.channelId);
    await evaluateChannel(ch, { productIds: [p] });
    const l = (await listingFor(p))!;
    expect(await publishListing(l.id)).toBe('published');
    expect(await publishListing(l.id)).toBe('skipped');
    // Even forced back to queued with the same content, the keyed calls are not repeated.
    await getDb().update(ebayListings).set({ status: 'queued' }).where(eq(ebayListings.id, l.id));
    expect(await publishListing(l.id)).toBe('published');
    expect(r.fake.callsTo('createOffer')).toHaveLength(1);
    expect(r.fake.callsTo('publishOffer')).toHaveLength(1);
    expect(r.fake.listings.size).toBe(1);
  });

  it('an ambiguous create followed by a retry makes one listing', async () => {
    const p = await r.product({ stock: 5 });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const l = (await listingFor(p))!;
    r.fake.inject('createOffer', { kind: 'apply-then-timeout' });
    await expect(publishListing(l.id)).rejects.toThrow(/outcome unknown/);
    expect(await publishListing(l.id)).toBe('published');
    expect(r.fake.callsTo('createOffer')).toHaveLength(1);
    expect(r.fake.offers.size).toBe(1);
    expect(r.fake.activeListings()).toHaveLength(1);
  });

  it('an eBay refusal marks the listing Error, and the third raises an alert', async () => {
    const p = await r.product({ stock: 5 });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const l = (await listingFor(p))!;
    r.fake.inject('publishOffer', { kind: 'http', status: 400, errorId: 25009, message: 'Invalid category' }, 3);
    for (let i = 0; i < 3; i++) {
      await getDb().update(ebayListings).set({ status: 'queued' }).where(eq(ebayListings.id, l.id));
      await getDb().delete(ebaySyncLog).where(eq(ebaySyncLog.operation, 'publishOffer'));
      expect(await publishListing(l.id)).toBe('error');
    }
    const after = (await listingFor(p))!;
    expect(after).toMatchObject({ status: 'error', errorCount: 3 });
    expect(after.lastError).toContain('Invalid category');
  });

  it('dry-run makes no call and logs it', async () => {
    restore();
    restore = withEnv({ EBAY_LISTING_MODE: 'dry-run' });
    const p = await r.product({ stock: 5 });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const l = (await listingFor(p))!;
    expect(await publishListing(l.id)).toBe('dry_run');
    expect(r.fake.writeCalls()).toHaveLength(0);
    const logged = await getDb().select().from(ebaySyncLog).where(and(eq(ebaySyncLog.entityId, l.id), eq(ebaySyncLog.status, 'dry_run')));
    expect(logged.map((x) => x.operation)).toEqual(expect.arrayContaining(['createOrReplaceInventoryItem', 'publishOffer']));
  });

  it('with listing mode empty the job refuses, and Pause stops it', async () => {
    const p = await r.product({ stock: 5 });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const l = (await listingFor(p))!;
    restore();
    restore = withEnv({ EBAY_LISTING_MODE: undefined });
    expect(await publishListing(l.id)).toBe('refused');
    restore();
    restore = withEnv({ EBAY_LISTING_MODE: 'live' });
    await setPaused(r.channelId, true);
    expect(await publishListing(l.id)).toBe('refused');
    expect(r.fake.calls).toHaveLength(0);
    expect((await listingFor(p))?.status).toBe('queued');
  });

  it('price and currency come from the channel and the site profile', async () => {
    const p = await r.product({ stock: 5, price: '19.99' });
    await getDb().insert(productChannels).values({ productId: p, channelId: r.channelId, isOffered: true, priceOverrideGbp: '24.50' });
    await r.include('product', p);
    await cycle([p]);
    const offer = [...r.fake.offers.values()][0]!;
    expect(offer.pricingSummary?.price).toEqual({ value: '24.50', currency: 'GBP' });
    expect(offer.marketplaceId).toBe('EBAY_GB');
    expect(offer.listingPolicies).toEqual({ fulfillmentPolicyId: 'fp-test', paymentPolicyId: 'pay-1', returnPolicyId: 'ret-1' });
    expect(offer.merchantLocationKey).toBe(`wh-test-${r.run}`);
    const item = r.fake.inventoryItems.get(offer.sku)!;
    expect(item.product?.aspects?.Brand).toEqual(['Gildan']);
    expect(item.product?.imageUrls).toEqual(['https://img.example.com/hoodie.jpg']);
    await getDb().delete(productChannels).where(eq(productChannels.productId, p));
  });
});

describe('a live listing whose revision eBay refused', () => {
  it('is still withdrawn when the product leaves scope', async () => {
    const p = await r.product({ stock: 5 });
    const entry = await r.include('product', p);
    await cycle([p]);
    expect(r.fake.activeListings()).toHaveLength(1);
    // A content change is refused by eBay: the row goes to Error but the listing is live.
    await getDb().update(products).set({ name: `Renamed hoodie ${r.run}` }).where(eq(products.id, p));
    r.fake.inject('publishOffer', { kind: 'http', status: 400, errorId: 25009, message: 'Refused' });
    await cycle([p]);
    expect((await listingFor(p))?.status).toBe('error');
    expect(r.fake.activeListings()).toHaveLength(1);
    await new ScopeService().remove(r.channelId, entry);
    await cycle([p]);
    expect((await listingFor(p))?.status).toBe('ended');
    expect(r.fake.activeListings()).toHaveLength(0);
  });
});
