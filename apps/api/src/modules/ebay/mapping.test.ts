/**
 * Section 3: delivery costs and their postage policies, seller policies and
 * locations, category mapping, item specifics and sizes.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { categories, channelDeliveryCosts, supplierAddresses, suppliers, warehouses } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { DeliveryCostsService, DeliveryCostValidationError, pushPolicy, resolveFromRows, validateBands, type DeliveryCostRow } from './delivery-costs.service.js';
import { ASPECT_TTL_MS, CategoriesService, mapSize } from './categories.service.js';
import { ensureLocations, sellerPolicies } from './setup.service.js';
import { loadEbayChannel } from './ebay-channels.js';
import { makeEbayRig, withEnv, type EbayTestRig } from './testing.js';
import { EbayOutboundRefusedError } from './guard.js';

const COMPANY = getSingletonCompanyId();
const RUN = randomUUID().slice(0, 8);
const costs = new DeliveryCostsService();
const cats = new CategoriesService();
let r: EbayTestRig;
let supplierId: string;
let categoryId: string;
let app: FastifyInstance;
let token: string;
let restoreEnv: () => void;

beforeAll(async () => {
  const db = getDb();
  r = await makeEbayRig();
  const [s] = await db
    .insert(suppliers)
    .values({ companyId: COMPANY, name: `Dropship ${RUN}`, slug: `dropship-${RUN}`, isDropshipActive: true, deliveryChargeGbp: '4.95', dispatchSlaMaxDays: 3 })
    .returning();
  supplierId = s!.id;
  await db.insert(supplierAddresses).values({ supplierId, line1: '1 Mill Lane', city: 'Leeds', postCode: 'LS1 1AA', country: 'GB', addressType: 'WAREHOUSE' });
  const [c] = await db.insert(categories).values({ companyId: COMPANY, name: `Hoodies ${RUN}`, slug: `hoodies-${RUN}` }).returning();
  categoryId = c!.id;
  app = await buildApp();
  await app.ready();
  token = app.jwt.sign({ userId: 'op', companyId: 'x', email: 'op@example.com', roles: ['admin'] });
  restoreEnv = withEnv({ EBAY_LISTING_MODE: 'live' });
});

afterAll(async () => {
  restoreEnv();
  const db = getDb();
  await db.delete(channelDeliveryCosts).where(eq(channelDeliveryCosts.channelId, r.channelId));
  await r.cleanup();
  await db.delete(supplierAddresses).where(eq(supplierAddresses.supplierId, supplierId));
  await db.delete(suppliers).where(eq(suppliers.id, supplierId));
  await db.delete(categories).where(eq(categories.id, categoryId));
  await app.close();
});

afterEach(() => vi.useRealTimers());

const row = (over: Partial<DeliveryCostRow>): DeliveryCostRow =>
  ({ id: randomUUID(), kind: 'weight_band', deletedAt: null, supplierId: null, maxWeightKg: '1.000', cost: '3.00', additionalItemCost: null, ...over }) as DeliveryCostRow;

describe('band resolution', () => {
  const bands = [row({ maxWeightKg: '0.500', cost: '2.50' }), row({ maxWeightKg: '2.000', cost: '4.00' }), row({ maxWeightKg: '10.000', cost: '9.00' })];
  const W = { kind: 'WAREHOUSE' as const };

  it('a weight exactly on a limit uses that band', () => {
    expect(resolveFromRows(bands, { weight: '0.500' }, W)).toMatchObject({ ok: true, row: { cost: '2.50' } });
    expect(resolveFromRows(bands, { weight: '10.000' }, W)).toMatchObject({ ok: true, row: { cost: '9.00' } });
  });

  it('just above a limit uses the next band', () => {
    expect(resolveFromRows(bands, { weight: '0.501' }, W)).toMatchObject({ ok: true, row: { cost: '4.00' } });
  });

  it('above the heaviest band, or with no weight, gives a reason', () => {
    expect(resolveFromRows(bands, { weight: '10.001' }, W)).toEqual({ ok: false, reason: 'above heaviest band' });
    expect(resolveFromRows(bands, { weight: null }, W)).toEqual({ ok: false, reason: 'no weight' });
    expect(resolveFromRows(bands, { weight: '0' }, W)).toEqual({ ok: false, reason: 'no weight' });
    expect(resolveFromRows([], { weight: '1' }, W)).toEqual({ ok: false, reason: 'no weight bands' });
  });

  it('a drop-ship product takes its supplier’s row, or says it has none', () => {
    const sup = row({ kind: 'supplier', supplierId: 's1', maxWeightKg: null, cost: '4.95' });
    expect(resolveFromRows([sup], { weight: null }, { kind: 'SUPPLIER', supplierId: 's1' })).toMatchObject({ ok: true, row: { cost: '4.95' } });
    expect(resolveFromRows([sup], { weight: null }, { kind: 'SUPPLIER', supplierId: 's2' })).toEqual({ ok: false, reason: 'supplier has no cost' });
  });
});

describe('band validation', () => {
  it('refuses overlapping (equal) and descending limits, and non-positive amounts', () => {
    expect(() => validateBands([{ maxWeightKg: 1, cost: 3 }, { maxWeightKg: 1, cost: 4 }])).toThrow(DeliveryCostValidationError);
    expect(() => validateBands([{ maxWeightKg: 2, cost: 3 }, { maxWeightKg: 1, cost: 4 }])).toThrow(/go up/);
    expect(() => validateBands([{ maxWeightKg: 1, cost: 0 }])).toThrow(/more than zero/);
    expect(() => validateBands([{ maxWeightKg: 1, cost: -1 }])).toThrow();
    expect(() => validateBands([{ maxWeightKg: 1, cost: 3, additionalItemCost: -1 }])).toThrow();
    expect(() => validateBands([{ maxWeightKg: 1, cost: 3, additionalItemCost: 0 }, { maxWeightKg: 2, cost: 4 }])).not.toThrow();
  });

  it('saving a band that collides with another is refused', async () => {
    await costs.saveBand(r.channelId, { maxWeightKg: 5, cost: 6 });
    await expect(costs.saveBand(r.channelId, { maxWeightKg: 5, cost: 7 })).rejects.toBeInstanceOf(DeliveryCostValidationError);
  });
});

describe('supplier rows', () => {
  it('are offered prefilled from the shop charge, and saving changes only the eBay table', async () => {
    const view = await costs.list(r.channelId);
    const mine = view.suppliers.find((s) => s.supplierId === supplierId)!;
    expect(mine).toMatchObject({ rowId: null, cost: null, shopCharge: '4.95', dispatchDays: 3 });

    const saved = await costs.saveSupplierCost(r.channelId, supplierId, '5.50');
    expect(saved).toMatchObject({ kind: 'supplier', cost: '5.50', destination: 'GB', currency: 'GBP', channelId: r.channelId });
    const [s] = await getDb().select().from(suppliers).where(eq(suppliers.id, supplierId));
    expect(s!.deliveryChargeGbp).toBe('4.95');

    // And the reverse: the shop charge changing leaves the eBay cost alone.
    await getDb().update(suppliers).set({ deliveryChargeGbp: '6.00' }).where(eq(suppliers.id, supplierId));
    const after = (await costs.list(r.channelId)).suppliers.find((x) => x.supplierId === supplierId)!;
    expect(after.cost).toBe('5.50');
    expect(after.shopCharge).toBe('6.00');
  });

  it('one row per supplier: saving again updates it', async () => {
    const a = await costs.saveSupplierCost(r.channelId, supplierId, '5.75');
    const b = await costs.saveSupplierCost(r.channelId, supplierId, '5.80');
    expect(b.id).toBe(a.id);
  });
});

describe('postage policies', () => {
  it('saving a cost creates one policy; pushing it again makes no call; changing it makes one update', async () => {
    const band = await costs.saveBand(r.channelId, { maxWeightKg: 1.5, cost: '3.20', additionalItemCost: '1.00' });
    r.fake.resetCalls();
    expect(await pushPolicy(band.id)).toBe('created');
    expect(await pushPolicy(band.id)).toBe('unchanged');
    expect(r.fake.callsTo('createFulfillmentPolicy')).toHaveLength(1);
    expect(r.fake.callsTo('updateFulfillmentPolicy')).toHaveLength(0);
    const [stored] = await getDb().select().from(channelDeliveryCosts).where(eq(channelDeliveryCosts.id, band.id));
    const policy = r.fake.fulfillmentPolicies.get(stored!.fulfilmentPolicyId!)!;
    expect(policy.shippingOptions[0]!.shippingServices[0]).toMatchObject({ shippingCost: { value: '3.20', currency: 'GBP' }, additionalShippingCost: { value: '1.00', currency: 'GBP' } });
    expect(policy.handlingTime).toEqual({ unit: 'DAY', value: 1 });
    expect(policy.marketplaceId).toBe('EBAY_GB');

    await costs.saveBand(r.channelId, { id: band.id, maxWeightKg: 1.5, cost: '3.40' });
    expect(await pushPolicy(band.id)).toBe('updated');
    expect(r.fake.callsTo('updateFulfillmentPolicy')).toHaveLength(1);
    expect(r.fake.callsTo('createFulfillmentPolicy')).toHaveLength(1);
  });

  it('a supplier policy charges nothing for further units and uses the supplier’s dispatch time', async () => {
    const sup = await costs.saveSupplierCost(r.channelId, supplierId, '4.50');
    await pushPolicy(sup.id);
    const [stored] = await getDb().select().from(channelDeliveryCosts).where(eq(channelDeliveryCosts.id, sup.id));
    const policy = r.fake.fulfillmentPolicies.get(stored!.fulfilmentPolicyId!)!;
    expect(policy.shippingOptions[0]!.shippingServices[0]!.additionalShippingCost).toEqual({ value: '0.00', currency: 'GBP' });
    expect(policy.handlingTime.value).toBe(3);
  });

  it('a timeout on create is reconciled by reading eBay, never creating twice', async () => {
    const band = await costs.saveBand(r.channelId, { maxWeightKg: 20, cost: '15.00' });
    r.fake.inject('createFulfillmentPolicy', { kind: 'apply-then-timeout' });
    await expect(pushPolicy(band.id)).rejects.toThrow(/outcome unknown/);
    expect(await pushPolicy(band.id)).toBe('created');
    const named = [...r.fake.fulfillmentPolicies.values()].filter((p) => p.name.includes('up to 20 kg'));
    expect(named).toHaveLength(1);
  });

  it('refuses while listing is off, and in dry-run makes no call', async () => {
    const band = await costs.saveBand(r.channelId, { maxWeightKg: 30, cost: '20.00' });
    const off = withEnv({ EBAY_LISTING_MODE: undefined });
    try {
      await expect(pushPolicy(band.id)).rejects.toBeInstanceOf(EbayOutboundRefusedError);
    } finally {
      off();
    }
    const dry = withEnv({ EBAY_LISTING_MODE: 'dry-run' });
    try {
      r.fake.resetCalls();
      expect(await pushPolicy(band.id)).toBe('dry_run');
      expect(r.fake.writeCalls()).toHaveLength(0);
    } finally {
      dry();
      restoreEnv = withEnv({ EBAY_LISTING_MODE: 'live' });
    }
  });

  it('the page route saves the row and reports the push', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/v1/ebay/channels/${r.channelId}/delivery-costs/bands`, headers: { authorization: `Bearer ${token}` }, payload: { maxWeightKg: 40, cost: '25.00' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.pushed).toBe('created');
    const bad = await app.inject({ method: 'POST', url: `/api/v1/ebay/channels/${r.channelId}/delivery-costs/bands`, headers: { authorization: `Bearer ${token}` }, payload: { maxWeightKg: 40, cost: '26.00' } });
    expect(bad.statusCode).toBe(400);
  });
});

describe('policies and locations', () => {
  it('lists the seller’s payment and returns policies', async () => {
    const p = await sellerPolicies(await loadEbayChannel(r.channelId));
    expect(p.payment[0]).toMatchObject({ id: 'pay-1' });
    expect(p.returns[0]).toMatchObject({ id: 'ret-1' });
  });

  it('creates one location per warehouse and drop-ship supplier, idempotently', async () => {
    const db = getDb();
    const [w] = await db.insert(warehouses).values({ companyId: COMPANY, name: `Main ${RUN}`, addressLine1: '2 Dock Road', city: 'Hull', postCode: 'HU1 1AA', country: 'GB' }).returning();
    const [bare] = await db.insert(warehouses).values({ companyId: COMPANY, name: `No address ${RUN}` }).returning();
    try {
      const first = await ensureLocations(r.channelId);
      const mine = first.filter((x) => [w!.id, bare!.id, supplierId].includes(x.refId));
      expect(mine.find((x) => x.refId === w!.id)?.outcome).toBe('created');
      expect(mine.find((x) => x.refId === supplierId)?.outcome).toBe('created');
      expect(mine.find((x) => x.refId === bare!.id)).toMatchObject({ outcome: 'skipped', reason: expect.stringContaining('postcode') });
      const creates = r.fake.callsTo('createOrReplaceInventoryLocation').length;
      const second = await ensureLocations(r.channelId);
      expect(second.find((x) => x.refId === w!.id)?.outcome).toBe('existing');
      expect(r.fake.callsTo('createOrReplaceInventoryLocation').length).toBe(creates);
      const ch = await loadEbayChannel(r.channelId);
      expect((ch.channel.config?.locationKeys as { warehouse: Record<string, string> }).warehouse[w!.id]).toMatch(/^wh-main-/);
    } finally {
      await db.delete(warehouses).where(eq(warehouses.id, w!.id));
      await db.delete(warehouses).where(eq(warehouses.id, bare!.id));
    }
  });
});

describe('categories', () => {
  it('maps, changes and removes a category, showing eBay’s suggestions', async () => {
    r.fake.categorySuggestions = [{ categoryId: '155183', categoryName: 'Hoodies & Sweatshirts', path: ['Clothes, Shoes & Accessories', 'Men', 'Men’s Clothing'] }];
    const sugg = await cats.suggestions(r.channelId, categoryId);
    expect(sugg[0]!.categoryId).toBe('155183');
    expect(r.fake.callsTo('getCategorySuggestions')[0]!.args[1]).toBe(`Hoodies ${RUN}`);
    await cats.setMapping(r.channelId, categoryId, { ebayCategoryId: '155183', ebayCategoryName: 'Hoodies & Sweatshirts' });
    expect((await cats.mapping(r.channelId, categoryId))?.ebayCategoryId).toBe('155183');
    await cats.setMapping(r.channelId, categoryId, { ebayCategoryId: '11484' });
    const changed = await cats.mapping(r.channelId, categoryId);
    expect(changed?.ebayCategoryId).toBe('11484');
    expect(changed?.ebayCategoryName).toBeNull();
    expect(await cats.removeMapping(r.channelId, categoryId)).toBe(true);
    expect(await cats.mapping(r.channelId, categoryId)).toBeUndefined();
    await expect(cats.setMapping(r.channelId, categoryId, { ebayCategoryId: 'abc' })).rejects.toThrow(/number/);
  });

  it('caches item specifics and refreshes them after their time-to-live', async () => {
    r.fake.aspects.set('155183', [
      { name: 'Brand', required: true, usage: 'REQUIRED', mode: 'FREE_TEXT', enabledForVariations: false, cardinality: 'SINGLE', values: [] },
      { name: 'Size', required: true, usage: 'REQUIRED', mode: 'SELECTION_ONLY', enabledForVariations: true, cardinality: 'SINGLE', values: ['XS', 'S', 'M', 'L', 'XL'] },
      { name: 'Colour', required: false, usage: 'RECOMMENDED', mode: 'FREE_TEXT', enabledForVariations: true, cardinality: 'SINGLE', values: [] },
    ]);
    await cats.setMapping(r.channelId, categoryId, { ebayCategoryId: '155183' });
    r.fake.resetCalls();
    const a = await cats.aspects(r.channelId, categoryId);
    expect(a.filter((x) => x.required).map((x) => x.name)).toEqual(['Brand', 'Size']);
    await cats.aspects(r.channelId, categoryId);
    expect(r.fake.callsTo('getItemAspectsForCategory')).toHaveLength(1);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + ASPECT_TTL_MS + 1000);
    await cats.aspects(r.channelId, categoryId);
    expect(r.fake.callsTo('getItemAspectsForCategory')).toHaveLength(2);
    const list = await cats.list(r.channelId);
    expect(list.find((c) => c.categoryId === categoryId)?.mapping?.requiredAspects).toEqual(['Brand', 'Size']);
    expect(list.find((c) => c.categoryId === categoryId)?.mapping?.sizeAspectName).toBe('Size');
  });

  it('maps sizes: by the map, by eBay’s list ignoring case, and reports the rest', async () => {
    await cats.setSizeMap(r.channelId, categoryId, { '2XL': 'XXL', ' ': 'x' });
    const m = (await cats.mapping(r.channelId, categoryId))!;
    expect(mapSize(m, '2XL')).toBe('XXL');
    expect(mapSize(m, '2xl')).toBe('XXL');
    expect(mapSize(m, 'm')).toBe('M');
    expect(mapSize(m, 'M')).toBe('M');
    expect(mapSize(m, '3XL')).toBeNull();
    expect(mapSize(m, '')).toBeNull();
    expect(m.sizeMap).toEqual({ '2XL': 'XXL' });
  });
});

describe('postage policy names', () => {
  it('stay distinct for suppliers whose long names share their first 64 characters', async () => {
    const db = getDb();
    const long = `Very Long Supplier Name Wholesale Clothing Distribution Company ${RUN}`;
    const made = await db
      .insert(suppliers)
      .values([
        { companyId: COMPANY, name: `${long} North`, slug: `long-n-${RUN}`, isDropshipActive: true },
        { companyId: COMPANY, name: `${long} South`, slug: `long-s-${RUN}`, isDropshipActive: true },
      ])
      .returning();
    try {
      const a = await costs.saveSupplierCost(r.channelId, made[0]!.id, '4.00');
      const b = await costs.saveSupplierCost(r.channelId, made[1]!.id, '5.00');
      expect(await pushPolicy(a.id)).toBe('created');
      expect(await pushPolicy(b.id)).toBe('created');
      const rows = await db.select().from(channelDeliveryCosts).where(eq(channelDeliveryCosts.channelId, r.channelId));
      const ida = rows.find((x) => x.id === a.id)!.fulfilmentPolicyId;
      const idb = rows.find((x) => x.id === b.id)!.fulfilmentPolicyId;
      expect(ida).not.toBe(idb);
      expect(r.fake.fulfillmentPolicies.get(idb!)!.shippingOptions[0]!.shippingServices[0]!.shippingCost.value).toBe('5.00');
      expect(r.fake.fulfillmentPolicies.get(idb!)!.name.length).toBeLessThanOrEqual(64);
    } finally {
      await db.delete(channelDeliveryCosts).where(eq(channelDeliveryCosts.channelId, r.channelId));
      for (const s of made) await db.delete(suppliers).where(eq(suppliers.id, s.id));
    }
  });
});
