/**
 * Load test for the eBay listing engine and stock sync (runbook section 11,
 * item 2), against the in-memory fake eBay. Never run it on a real database:
 * it inserts 105,000 products. Use a throwaway one:
 *
 *   createdb ebay_load && DATABASE_URL=.../ebay_load npx drizzle-kit migrate   (in apps/api)
 *   DATABASE_URL=.../ebay_load JWT_SECRET=... npx tsx apps/api/scripts/ebay/load-test.ts
 *
 * Measures: a full evaluate pass over 100,000 products in 10,000 groups; an
 * incremental pass after 100 changes; a reconcile over 5,000 live SKUs after
 * 50 changes, which must send exactly those 50 SKUs.
 */
import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { getDb, closeDatabase } from '../../src/config/database.js';
import {
  categories,
  channelDeliveryCosts,
  channelListingScopes,
  ebayCategoryMap,
  ebayListingItems,
  ebayListings,
  productGroups,
  products,
  stockItems,
  warehouses,
} from '../../src/db/schema/index.js';
import { getSingletonCompanyId } from '../../src/shared/auth/company.js';
import { ensureEbayChannel } from '../../src/modules/ebay/bootstrap.js';
import { loadEbayChannel, patchChannelConfig, patchChannelSettings } from '../../src/modules/ebay/ebay-channels.js';
import { evaluateChannel } from '../../src/modules/ebay/evaluate.service.js';
import { reconcile } from '../../src/modules/ebay/stock-sync.service.js';
import { connectAccount, installFakes, withEnv } from '../../src/modules/ebay/testing.js';

const GROUPS = Number(process.env.LOAD_GROUPS ?? 10_000);
const PER_GROUP = 10;
const LIVE_SINGLES = Number(process.env.LOAD_LIVE_SKUS ?? 5_000);
const SIZES = ['XS', 'S', 'M', 'L', 'XL'];
const COLOURS = ['Black', 'Navy'];

const time = async <T>(label: string, fn: () => Promise<T>): Promise<{ result: T; ms: number }> => {
  const t = Date.now();
  const result = await fn();
  const ms = Date.now() - t;
  console.log(`${label.padEnd(46)} ${(ms / 1000).toFixed(1)} s`);
  return { result, ms };
};

async function main() {
  const restore = withEnv({ EBAY_LISTING_MODE: 'dry-run', EBAY_STOCK_PUSH_ENABLED: 'true' });
  const db = getDb();
  const COMPANY = getSingletonCompanyId();
  const run = randomUUID().slice(0, 6);
  const { fake, auth } = installFakes();
  const channelId = (await ensureEbayChannel(`ebay-load-${run}`, { displayName: `eBay load ${run}` })).id;
  await connectAccount(channelId, auth);
  await patchChannelSettings(channelId, { paymentPolicyId: 'pay', returnPolicyId: 'ret' });
  const [wh] = await db.insert(warehouses).values({ companyId: COMPANY, name: `Load ${run}`, postCode: 'HU1 1AA', city: 'Hull', country: 'GB' }).returning();
  const [cat] = await db.insert(categories).values({ companyId: COMPANY, name: `Load ${run}`, slug: `load-${run}` }).returning();
  await db.insert(ebayCategoryMap).values({
    companyId: COMPANY, channelId, categoryId: cat!.id, ebayCategoryId: '155183', ebayCategoryName: 'Hoodies', sizeAspectName: 'Size', aspectsFetchedAt: new Date(),
    aspects: [
      { name: 'Brand', required: true, usage: 'REQUIRED', mode: 'FREE_TEXT', enabledForVariations: false, cardinality: 'SINGLE', values: [] },
      { name: 'Size', required: false, usage: 'RECOMMENDED', mode: 'SELECTION_ONLY', enabledForVariations: true, cardinality: 'SINGLE', values: SIZES },
      { name: 'Colour', required: false, usage: 'RECOMMENDED', mode: 'FREE_TEXT', enabledForVariations: true, cardinality: 'SINGLE', values: [] },
    ],
  });
  await db.insert(channelDeliveryCosts).values({ companyId: COMPANY, channelId, destination: 'GB', currency: 'GBP', kind: 'weight_band', maxWeightKg: '30.000', cost: '3.95', fulfilmentPolicyId: 'fp', policyHash: 'x' });
  await patchChannelConfig(channelId, { locationKeys: { warehouse: { [wh!.id]: `wh-${run}` }, supplier: {} } });

  // ── Data: 10,000 groups × 10 products, plus 5,000 standalone live SKUs ──
  const { ms: seedMs } = await time(`seed ${GROUPS * PER_GROUP + LIVE_SINGLES} products`, async () => {
    for (let g0 = 0; g0 < GROUPS; g0 += 500) {
      const groupRows = await db
        .insert(productGroups)
        .values(Array.from({ length: Math.min(500, GROUPS - g0) }, (_, i) => ({ companyId: COMPANY, name: `Load hoodie ${run} ${g0 + i}`, slug: `load-${run}-g${g0 + i}`, longDescription: 'A hoodie.', attributeAxes: ['size', 'colour'] })))
        .returning({ id: productGroups.id });
      const prodValues = groupRows.flatMap((g, gi) =>
        Array.from({ length: PER_GROUP }, (_, k) => ({
          companyId: COMPANY, name: `Load hoodie ${run} ${g0 + gi} ${SIZES[k % 5]} ${COLOURS[Math.floor(k / 5)]}`, stockCode: `LD-${run}-${g0 + gi}-${k}`, brand: 'Gildan', ean: '5012345678900', weight: '0.500',
          minSellingPrice: '19.99', heroImageUrl: 'https://img.example.com/h.jpg', longDescription: 'A hoodie.', categoryId: cat!.id, groupId: g.id,
          attributes: { size: SIZES[k % 5]!, colour: COLOURS[Math.floor(k / 5)]! }, slug: `ld-${run}-${g0 + gi}-${k}`,
        })),
      );
      for (let i = 0; i < prodValues.length; i += 1000) {
        const rows = await db.insert(products).values(prodValues.slice(i, i + 1000)).returning({ id: products.id });
        // Three units each: the default warehouse rule lists above 2 free.
        await db.insert(stockItems).values(rows.flatMap((r) => [0, 1, 2].map(() => ({ companyId: COMPANY, productId: r.id, warehouseId: wh!.id, status: 'IN_STOCK' as const }))));
      }
    }
  });

  await db.insert(channelListingScopes).values({ companyId: COMPANY, channelId, level: 'category', refId: cat!.id, action: 'include' });

  // ── 1. A full evaluate pass ──────────────────────────────────────────────
  const full = await time('full evaluate (100,000 products)', () => loadEbayChannel(channelId).then((ch) => evaluateChannel(ch, { full: true })));
  console.log(`  ${JSON.stringify(full.result)}`);
  const byStatus = await db.select({ status: ebayListings.status, kind: ebayListings.kind, n: sql<number>`count(*)::int` }).from(ebayListings).where(eq(ebayListings.channelId, channelId)).groupBy(ebayListings.status, ebayListings.kind);
  console.log(`  listings: ${JSON.stringify(byStatus)}`);

  // The publish job would now list them; mark them live so the next pass watches only changes.
  await db.execute(sql`UPDATE ebay_listings SET status = 'active', ebay_listing_id = 'L' || substr(id::text, 1, 8), desired_state = 'listed', published_hash = content_hash WHERE channel_id = ${channelId} AND status = 'queued'`);

  // ── 2. An incremental pass after 100 changes ─────────────────────────────
  const some = await db.select({ id: products.id }).from(products).where(eq(products.categoryId, cat!.id)).limit(100);
  await db.update(products).set({ minSellingPrice: '21.99', updatedAt: new Date() }).where(inArray(products.id, some.map((s) => s.id)));
  const inc = await time('incremental evaluate (100 changes)', () => loadEbayChannel(channelId).then((ch) => evaluateChannel(ch)));
  console.log(`  looked ${inc.result.looked}, queued ${inc.result.queued}`);

  // ── 3. Reconcile over 5,000 live SKUs with 50 changes ────────────────────
  const singles = await db
    .insert(products)
    .values(Array.from({ length: LIVE_SINGLES }, (_, i) => ({ companyId: COMPANY, name: `Live tee ${run} ${i}`, stockCode: `LV-${run}-${i}`, brand: 'Gildan', weight: '0.200', minSellingPrice: '9.99', categoryId: cat!.id, slug: `lv-${run}-${i}` })))
    .returning({ id: products.id });
  for (let i = 0; i < singles.length; i += 1000) {
    await db.insert(stockItems).values(singles.slice(i, i + 1000).flatMap((p) => [0, 1, 2].map(() => ({ companyId: COMPANY, productId: p.id, warehouseId: wh!.id, status: 'IN_STOCK' as const }))));
  }
  for (let i = 0; i < singles.length; i += 1000) {
    const ls = await db
      .insert(ebayListings)
      .values(singles.slice(i, i + 1000).map((p) => ({ companyId: COMPANY, channelId, kind: 'single', productId: p.id, status: 'active', ebayListingId: `L${p.id.slice(0, 8)}` })))
      .returning({ id: ebayListings.id, productId: ebayListings.productId });
    await db.insert(ebayListingItems).values(ls.map((l) => ({ listingId: l.id, channelId, productId: l.productId!, sku: `SKU-${l.productId!.slice(0, 12)}`, offerId: `of-${l.id.slice(0, 8)}`, lastPushedQty: 3, lastPushedPrice: '9.99', currency: 'GBP', state: 'active' })));
    for (const l of ls) {
      const sku = `SKU-${l.productId!.slice(0, 12)}`;
      fake.inventoryItems.set(sku, { sku, availability: { shipToLocationAvailability: { quantity: 3 } } } as never);
      fake.offers.set(`of-${l.id.slice(0, 8)}`, { offerId: `of-${l.id.slice(0, 8)}`, sku, marketplaceId: 'EBAY_GB', format: 'FIXED_PRICE', availableQuantity: 3, pricingSummary: { price: { value: '9.99', currency: 'GBP' } } } as never);
    }
  }
  const changed = singles.slice(0, 50).map((p) => p.id);
  await db.execute(sql`DELETE FROM stock_items WHERE id IN (SELECT DISTINCT ON (product_id) id FROM stock_items WHERE product_id = ANY(${sql.raw(`ARRAY[${changed.map((c) => `'${c}'::uuid`).join(',')}]`)}) AND status = 'IN_STOCK')`);
  fake.resetCalls();
  const rec = await time('reconcile (5,000 live SKUs, 50 changed)', () => reconcile(channelId));
  const calls = fake.callsTo('bulkUpdatePriceQuantity');
  const skus = calls.reduce((n, c) => n + ((c.args[0] as unknown[] | undefined)?.length ?? 0), 0);
  console.log(`  looked ${rec.result.looked}, SKUs sent ${rec.result.skusSent}, calls ${calls.length}, SKUs in calls ${skus}`);
  if (rec.result.skusSent !== 50 || skus !== 50 || calls.length !== 50) throw new Error(`reconcile sent ${rec.result.skusSent} SKUs in ${calls.length} calls (${skus} in the calls); expected exactly 50 (one call per changed listing)`);

  console.log(JSON.stringify({ seedMs, fullMs: full.ms, fullLooked: full.result.looked, incMs: inc.ms, incLooked: inc.result.looked, reconcileMs: rec.ms, reconcileCalls: calls.length, reconcileSkus: skus }));
  restore();
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDatabase().catch(() => {}));
