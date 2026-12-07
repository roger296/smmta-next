/**
 * Test helpers for the eBay integration: a throwaway eBay channel, a connected
 * account on the fake OAuth server, and a fresh fake gateway. Never imported
 * by production code.
 */
import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { resetEnvForTests } from '../../config/env.js';
import { channelAccounts, channels } from '../../db/schema/index.js';
import {
  FakeEbay,
  FakeEbayAuth,
  resetEbayForTests,
  resetRateLimitsForTests,
  setEbayAuthForTests,
  setEbayForTests,
} from '../../integrations/ebay/index.js';
import { resetCryptoForTests } from '../../shared/crypto/encrypt.js';
import { loadEbayChannel, type EbayChannel } from './ebay-channels.js';
import { getEbayTokens, resetEbayTokensForTests } from './token.service.js';

export interface EbayTestRig {
  fake: FakeEbay;
  auth: FakeEbayAuth;
  channelId: string;
  accountId: string;
  channel: () => Promise<EbayChannel>;
  cleanup: () => Promise<void>;
}

/** Fresh fakes wired into the factory. */
export function installFakes(): { fake: FakeEbay; auth: FakeEbayAuth } {
  // Token storage encrypts; tests supply their own key, as the supplier tests do.
  if (!process.env.ENCRYPTION_KEY && !process.env.JWT_SECRET) {
    process.env.ENCRYPTION_KEY = 'ebay-test-encryption-key-with-entropy';
    resetCryptoForTests();
  }
  resetEbayForTests();
  resetEbayTokensForTests();
  resetRateLimitsForTests();
  const auth = new FakeEbayAuth();
  const fake = new FakeEbay(getEbayTokens());
  setEbayAuthForTests(auth);
  setEbayForTests(fake);
  return { fake, auth };
}

/** An eBay channel (site profile, optional settings), not connected. */
export async function makeEbayChannel(opts: { settings?: Record<string, unknown>; paused?: boolean } = {}): Promise<string> {
  const db = getDb();
  const run = randomUUID().slice(0, 8);
  const [c] = await db
    .insert(channels)
    .values({
      slug: `ebay-test-${run}`,
      kind: 'MARKETPLACE',
      displayName: `eBay test ${run}`,
      config: { siteProfile: { marketplaceId: 'EBAY_GB' }, settings: opts.settings ?? {}, paused: opts.paused ?? false },
    })
    .returning({ id: channels.id });
  return c!.id;
}

/** A connected account for the channel, its tokens issued by the fake OAuth server. */
export async function connectAccount(channelId: string, auth: FakeEbayAuth): Promise<string> {
  const db = getDb();
  const [acc] = await db
    .insert(channelAccounts)
    .values({ provider: 'ebay', environment: 'sandbox', status: 'disconnected', displayName: 'Test seller' })
    .returning({ id: channelAccounts.id });
  const grant = await auth.exchangeCode(`code-${acc!.id}`);
  await getEbayTokens().storeGrant(acc!.id, grant);
  await db.update(channels).set({ accountId: acc!.id }).where(eq(channels.id, channelId));
  return acc!.id;
}

/** The whole rig: fakes, a channel and a connected account. */
export async function makeEbayRig(opts: { settings?: Record<string, unknown>; paused?: boolean } = {}): Promise<EbayTestRig> {
  const startedAt = new Date(Date.now() - 1000);
  const { fake, auth } = installFakes();
  const channelId = await makeEbayChannel(opts);
  const accountId = await connectAccount(channelId, auth);
  return {
    fake,
    auth,
    channelId,
    accountId,
    channel: () => loadEbayChannel(channelId),
    cleanup: async () => {
      const db = getDb();
      // Leave the outbox as we found it: nothing dispatches these in tests.
      await db.execute(sql`DELETE FROM domain_events WHERE (event_type LIKE 'ebay.%' OR event_type = 'stock.level_changed') AND created_at >= ${startedAt} AND processed_at IS NULL`);
      await db.delete(channels).where(eq(channels.id, channelId));
      await db.delete(channelAccounts).where(inArray(channelAccounts.id, [accountId]));
    },
  };
}

/** Set env switches for one test; returns a restore function. */
export function withEnv(vars: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvForTests();
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetEnvForTests();
  };
}

// ---------------------------------------------------------------------------
// Listable products (sections 4 onwards)
// ---------------------------------------------------------------------------

import { categories, channelDeliveryCosts, channelListingRules, channelListingScopes, ebayCategoryMap, ebayListingItems, ebayListings, productListingSettings, products, stockItems, warehouses } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { ensureDefaultRules } from './scope.service.js';
import { patchChannelConfig, patchChannelSettings } from './ebay-channels.js';

export interface ListingRig extends EbayTestRig {
  warehouseId: string;
  categoryId: string;
  bandId: string;
  run: string;
  /** Creates a product ready for eBay in the mapped category, with `stock` warehouse units. */
  product: (opts?: { stock?: number; price?: string; name?: string; stockCode?: string | null; brand?: string | null; weight?: string | null; heroImageUrl?: string | null; attributes?: Record<string, string>; groupId?: string | null; categoryId?: string | null }) => Promise<string>;
  setStock: (productId: string, units: number) => Promise<void>;
  include: (level: string, refId: string, action?: 'include' | 'exclude') => Promise<string>;
  cleanupListing: () => Promise<void>;
}

export async function makeListingRig(opts: { settings?: Record<string, unknown> } = {}): Promise<ListingRig> {
  const rig = await makeEbayRig({ settings: { paymentPolicyId: 'pay-1', returnPolicyId: 'ret-1', ...(opts.settings ?? {}) } });
  const db = getDb();
  const COMPANY = getSingletonCompanyId();
  const run = randomUUID().slice(0, 8);
  const [w] = await db.insert(warehouses).values({ companyId: COMPANY, name: `Listing test ${run}`, postCode: 'HU1 1AA', city: 'Hull', country: 'GB' }).returning();
  const [cat] = await db.insert(categories).values({ companyId: COMPANY, name: `eBay test ${run}`, slug: `ebay-test-${run}` }).returning();
  await db.insert(ebayCategoryMap).values({
    companyId: COMPANY,
    channelId: rig.channelId,
    categoryId: cat!.id,
    ebayCategoryId: '155183',
    ebayCategoryName: 'Test category',
    aspects: [
      { name: 'Brand', required: true, usage: 'REQUIRED', mode: 'FREE_TEXT', enabledForVariations: false, cardinality: 'SINGLE', values: [] },
      { name: 'Size', required: false, usage: 'RECOMMENDED', mode: 'SELECTION_ONLY', enabledForVariations: true, cardinality: 'SINGLE', values: ['XS', 'S', 'M', 'L', 'XL', 'XXL'] },
      { name: 'Colour', required: false, usage: 'RECOMMENDED', mode: 'FREE_TEXT', enabledForVariations: true, cardinality: 'SINGLE', values: [] },
    ],
    aspectsFetchedAt: new Date(),
    sizeAspectName: 'Size',
  });
  const [band] = await db
    .insert(channelDeliveryCosts)
    .values({ companyId: COMPANY, channelId: rig.channelId, destination: 'GB', currency: 'GBP', kind: 'weight_band', maxWeightKg: '30.000', cost: '3.95', fulfilmentPolicyId: 'fp-test', policyHash: 'x' })
    .returning();
  await patchChannelConfig(rig.channelId, { locationKeys: { warehouse: { [w!.id]: `wh-test-${run}` }, supplier: {} } });
  await ensureDefaultRules(rig.channelId);
  const made: string[] = [];

  const setStock = async (productId: string, units: number) => {
    await db.delete(stockItems).where(eq(stockItems.productId, productId));
    if (units > 0) {
      await db.insert(stockItems).values(Array.from({ length: units }, () => ({ companyId: COMPANY, productId, warehouseId: w!.id, status: 'IN_STOCK' as const })));
    }
  };

  return {
    ...rig,
    warehouseId: w!.id,
    categoryId: cat!.id,
    bandId: band!.id,
    run,
    product: async (o = {}) => {
      const n = made.length + 1;
      const [p] = await db
        .insert(products)
        .values({
          companyId: COMPANY,
          name: o.name ?? `eBay test hoodie ${run} ${n}`,
          stockCode: o.stockCode === undefined ? `EBT-${run}-${n}` : o.stockCode,
          brand: o.brand === undefined ? 'Gildan' : o.brand,
          ean: '5012345678900',
          weight: o.weight === undefined ? '0.500' : o.weight,
          minSellingPrice: o.price ?? '19.99',
          heroImageUrl: o.heroImageUrl === undefined ? 'https://img.example.com/hoodie.jpg' : o.heroImageUrl,
          longDescription: 'A warm hoodie.',
          categoryId: o.categoryId === undefined ? cat!.id : o.categoryId,
          attributes: o.attributes ?? null,
          groupId: o.groupId ?? null,
          slug: `ebt-${run}-${n}-${randomUUID().slice(0, 4)}`,
        })
        .returning();
      made.push(p!.id);
      await setStock(p!.id, o.stock ?? 5);
      return p!.id;
    },
    setStock,
    include: async (level, refId, action = 'include') => {
      const [row] = await db.insert(channelListingScopes).values({ companyId: COMPANY, channelId: rig.channelId, level, refId, action }).returning();
      return row!.id;
    },
    cleanupListing: async () => {
      if (made.length) {
        const listings = await db.select({ id: ebayListings.id }).from(ebayListings).where(eq(ebayListings.channelId, rig.channelId));
        if (listings.length) await db.delete(ebayListingItems).where(inArray(ebayListingItems.listingId, listings.map((l) => l.id)));
        await db.delete(ebayListings).where(eq(ebayListings.channelId, rig.channelId));
        await db.delete(productListingSettings).where(inArray(productListingSettings.productId, made));
        await db.delete(stockItems).where(inArray(stockItems.productId, made));
        await db.delete(products).where(inArray(products.id, made));
      }
      await db.delete(channelListingScopes).where(eq(channelListingScopes.channelId, rig.channelId));
      await db.delete(channelListingRules).where(eq(channelListingRules.channelId, rig.channelId));
      await db.delete(channelDeliveryCosts).where(eq(channelDeliveryCosts.channelId, rig.channelId));
      await db.delete(ebayCategoryMap).where(eq(ebayCategoryMap.channelId, rig.channelId));
      await rig.cleanup();
      await db.delete(categories).where(eq(categories.id, cat!.id));
      await db.delete(warehouses).where(eq(warehouses.id, w!.id));
    },
  };
}

export { patchChannelSettings };
