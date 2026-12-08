/**
 * Loads what the group engine needs: the group rows, their members, existing
 * group listings with their live items, members' live single listings, and
 * members whose live item sits on some other listing (moving between groups).
 */
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { ebayListingItems, ebayListings, productGroups, products } from '../../db/schema/index.js';
import type { ExistingGroupListing, GroupInput } from './group-engine.js';
import { isLive, type ListingState } from './lifecycle.js';
import { loadProductFacts } from './listing-facts.js';

export interface ListingFactsGroup {
  id: string;
  name: string;
  description: string | null;
  longDescription: string | null;
  heroImageUrl: string | null;
  galleryImageUrls: string[] | null;
  attributeAxes: string[] | null;
}

export async function loadGroupInputs(channelId: string, groupIds: string[], now: Date): Promise<GroupInput[]> {
  if (groupIds.length === 0) return [];
  const db = getDb();
  const groups = await db.select().from(productGroups).where(inArray(productGroups.id, groupIds));
  const memberRows = await db.select({ id: products.id, groupId: products.groupId }).from(products).where(and(inArray(products.groupId, groupIds), isNull(products.deletedAt)));
  const memberIds = memberRows.map((m) => m.id);
  const facts = await loadProductFacts(channelId, memberIds, now);
  const listings = await db
    .select()
    .from(ebayListings)
    .where(and(eq(ebayListings.channelId, channelId), isNull(ebayListings.deletedAt), inArray(ebayListings.groupId, groupIds), eq(ebayListings.kind, 'group')));
  const items = listings.length
    ? await db.select().from(ebayListingItems).where(and(inArray(ebayListingItems.listingId, listings.map((l) => l.id)), ne(ebayListingItems.state, 'removed')))
    : [];
  const singles = memberIds.length
    ? await db
        .select()
        .from(ebayListings)
        .where(and(eq(ebayListings.channelId, channelId), eq(ebayListings.kind, 'single'), isNull(ebayListings.deletedAt), inArray(ebayListings.productId, memberIds)))
    : [];
  const liveSingles = new Set(singles.filter((s) => isLive(s.status as ListingState) || (!!s.ebayListingId && s.status !== 'ended')).map((s) => s.productId!));
  const otherItems = memberIds.length
    ? await db
        .select({ productId: ebayListingItems.productId, listingId: ebayListingItems.listingId, groupId: ebayListings.groupId })
        .from(ebayListingItems)
        .innerJoin(ebayListings, eq(ebayListings.id, ebayListingItems.listingId))
        .where(and(eq(ebayListingItems.channelId, channelId), inArray(ebayListingItems.productId, memberIds), ne(ebayListingItems.state, 'removed'), eq(ebayListings.kind, 'group')))
    : [];

  return groups.map((g) => {
    const mine = memberRows.filter((m) => m.groupId === g.id).map((m) => facts.get(m.id)).filter((f): f is NonNullable<typeof f> => !!f);
    const myListings: ExistingGroupListing[] = listings
      .filter((l) => l.groupId === g.id)
      .map((l) => ({
        id: l.id,
        splitKey: l.splitKey,
        status: l.status as ListingState,
        desiredState: l.desiredState as 'listed' | 'ended',
        ebayListingId: l.ebayListingId,
        publishedHash: l.publishedHash,
        contentHash: l.contentHash,
        outOfStockSince: l.outOfStockSince,
        productIds: items.filter((i) => i.listingId === l.id).map((i) => i.productId),
      }));
    return {
      group: {
        id: g.id,
        name: g.name,
        description: g.description,
        longDescription: g.longDescription,
        heroImageUrl: g.heroImageUrl,
        galleryImageUrls: (g.galleryImageUrls as string[] | null) ?? null,
        attributeAxes: g.attributeAxes,
      },
      members: mine,
      liveSingles: new Set(mine.map((m) => m.productId).filter((id) => liveSingles.has(id))),
      elsewhere: new Set(otherItems.filter((o) => o.groupId !== g.id).map((o) => o.productId)),
      groupListings: myListings,
    };
  });
}

/** Groups of the given products. */
export async function groupIdsOf(productIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < productIds.length; i += 1000) {
    const rows = await getDb()
      .select({ id: products.id, groupId: products.groupId })
      .from(products)
      .where(inArray(products.id, productIds.slice(i, i + 1000)));
    for (const r of rows) if (r.groupId) out.set(r.id, r.groupId);
  }
  return out;
}
