/**
 * Section 5 against the test database and the fake eBay: variation listings
 * end to end, changes after publication, and singles not converted.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { ebayListingItems, ebayListings, productGroups, products } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { evaluateChannel } from './evaluate.service.js';
import { publishListing } from './publish.service.js';
import { loadEbayChannel } from './ebay-channels.js';
import { makeListingRig, withEnv, type ListingRig } from './testing.js';

const COMPANY = getSingletonCompanyId();
let r: ListingRig;
let restore: () => void;
const groups: string[] = [];

beforeEach(async () => {
  r = await makeListingRig();
  restore = withEnv({ EBAY_LISTING_MODE: 'live' });
});
afterEach(async () => {
  restore();
  const db = getDb();
  await db.delete(ebayListingItems).where(eq(ebayListingItems.channelId, r.channelId));
  await db.delete(ebayListings).where(eq(ebayListings.channelId, r.channelId));
  if (groups.length) await db.update(products).set({ groupId: null }).where(inArray(products.groupId, groups));
  await r.cleanupListing();
  if (groups.length) await db.delete(productGroups).where(inArray(productGroups.id, groups.splice(0)));
});

async function makeGroup(axes: string[] = ['size', 'colour']): Promise<string> {
  const [g] = await getDb()
    .insert(productGroups)
    .values({ companyId: COMPANY, name: `Heavy Blend Hoodie ${r.run}`, slug: `hb-${r.run}-${randomUUID().slice(0, 4)}`, longDescription: 'A heavy blend hoodie.', attributeAxes: axes })
    .returning();
  groups.push(g!.id);
  return g!.id;
}

async function groupListings(groupId: string) {
  return getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.groupId, groupId)));
}

async function liveItems(listingId: string) {
  return getDb().select().from(ebayListingItems).where(and(eq(ebayListingItems.listingId, listingId), ne(ebayListingItems.state, 'removed')));
}

/** Evaluate these products and publish whatever got queued, repeatedly until nothing is queued. */
async function cycle(productIds: string[]) {
  for (let i = 0; i < 3; i++) {
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds });
    const queued = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.status, 'queued')));
    if (queued.length === 0) return;
    for (const l of queued) await publishListing(l.id);
  }
}

describe('variation listings', () => {
  it('a size-and-colour group is one listing with the right grid, prices and quantities', async () => {
    const g = await makeGroup();
    const ids = [
      await r.product({ groupId: g, stock: 5, price: '21.00', attributes: { size: 'M', colour: 'Navy' } }),
      await r.product({ groupId: g, stock: 0, price: '21.00', attributes: { size: 'L', colour: 'Navy' } }),
      await r.product({ groupId: g, stock: 1, price: '23.00', attributes: { size: 'XXL', colour: 'Black' } }),
    ];
    await r.include('group', g);
    await cycle(ids);
    const [l] = await groupListings(g);
    expect(l).toMatchObject({ kind: 'group', status: 'active' });
    expect(r.fake.activeListings()).toHaveLength(1);
    const ebayGroup = r.fake.groups.get(l!.inventoryItemGroupKey!)!;
    expect(ebayGroup.variesBy?.specifications).toEqual([
      { name: 'Size', values: ['M', 'L', 'XXL'] },
      { name: 'Colour', values: ['Black', 'Navy'] },
    ]);
    expect(ebayGroup.variesBy?.aspectsImageVariesBy).toEqual(['Colour']);
    const items = await liveItems(l!.id);
    expect(items.map((i) => [i.productId, i.lastPushedQty, i.lastPushedPrice]).sort()).toEqual(
      [
        [ids[0], 5, '21.00'],
        [ids[1], 0, '21.00'],
        [ids[2], 1, '23.00'],
      ].sort(),
    );
    for (const i of items) expect(r.fake.offers.get(i.offerId!)?.listing?.listingId).toBe(l!.ebayListingId);
  });

  it('buying one variation in the fake reduces only that SKU', async () => {
    const g = await makeGroup();
    const a = await r.product({ groupId: g, stock: 5, attributes: { size: 'M', colour: 'Red' } });
    const b = await r.product({ groupId: g, stock: 4, attributes: { size: 'L', colour: 'Red' } });
    await r.include('group', g);
    await cycle([a, b]);
    const [l] = await groupListings(g);
    const items = await liveItems(l!.id);
    const skuA = items.find((i) => i.productId === a)!.sku;
    const skuB = items.find((i) => i.productId === b)!.sku;
    r.fake.buy(skuA, 2);
    expect(r.fake.quantityOf(skuA)).toBe(3);
    expect(r.fake.quantityOf(skuB)).toBe(4);
  });

  it('adding, removing and moving a variant keep the listing id', async () => {
    const g = await makeGroup();
    const h = await makeGroup();
    const a = await r.product({ groupId: g, stock: 5, attributes: { size: 'M', colour: 'Red' } });
    const b = await r.product({ groupId: g, stock: 5, attributes: { size: 'L', colour: 'Red' } });
    await r.include('group', g);
    await r.include('group', h);
    await cycle([a, b]);
    const [first] = await groupListings(g);
    const listingId = first!.ebayListingId;

    // Add a variant.
    const c = await r.product({ groupId: g, stock: 5, attributes: { size: 'S', colour: 'Blue' } });
    await cycle([a, b, c]);
    expect((await groupListings(g))[0]!.ebayListingId).toBe(listingId);
    expect((await liveItems(first!.id)).map((i) => i.productId).sort()).toEqual([a, b, c].sort());

    // Remove one from scope.
    await r.include('product', c, 'exclude');
    await cycle([a, b, c]);
    expect((await groupListings(g))[0]!.ebayListingId).toBe(listingId);
    expect((await liveItems(first!.id)).map((i) => i.productId).sort()).toEqual([a, b].sort());
    expect(r.fake.groups.get(first!.inventoryItemGroupKey!)!.variantSKUs).not.toContain(`EBT-${r.run}-3`);

    // Move one to another group: it leaves its old listing before joining the new one.
    const d = await r.product({ groupId: h, stock: 5, attributes: { size: 'M', colour: 'Green' } });
    await getDb().update(products).set({ groupId: h }).where(eq(products.id, b));
    await cycle([a, b, d]);
    expect((await groupListings(g))[0]!.ebayListingId).toBe(listingId);
    expect((await liveItems(first!.id)).map((i) => i.productId)).toEqual([a]);
    const [newer] = await groupListings(h);
    expect((await liveItems(newer!.id)).map((i) => i.productId).sort()).toEqual([b, d].sort());
  });

  it('a group whose members were first listed singly is not silently converted', async () => {
    const g = await makeGroup();
    const a = await r.product({ groupId: g, stock: 5, attributes: { size: 'M', colour: 'Red' } });
    await r.include('group', g);
    await cycle([a]); // the only member: a single listing
    expect((await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, a))))[0]?.status).toBe('active');
    const b = await r.product({ groupId: g, stock: 5, attributes: { size: 'L', colour: 'Red' } });
    await cycle([a, b]);
    expect(await groupListings(g)).toHaveLength(0);
    const singles = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.kind, 'single')));
    expect(singles.filter((s) => s.status === 'active').map((s) => s.productId).sort()).toEqual([a, b].sort());
  });

  it('a group whose members are all set to Never ends', async () => {
    const g = await makeGroup();
    const a = await r.product({ groupId: g, stock: 5, attributes: { size: 'M', colour: 'Red' } });
    const b = await r.product({ groupId: g, stock: 5, attributes: { size: 'L', colour: 'Red' } });
    await r.include('group', g);
    await cycle([a, b]);
    await r.include('group', g, 'exclude');
    await cycle([a, b]);
    expect((await groupListings(g))[0]?.status).toBe('ended');
    expect(r.fake.activeListings()).toHaveLength(0);
  });
});
