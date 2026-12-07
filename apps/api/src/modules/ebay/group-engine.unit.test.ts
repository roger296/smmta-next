/** Section 5, pure: the group engine against synthetic facts. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decideGroup, splitByColour, type GroupInput, type PartDecision } from './group-engine.js';
import type { EngineContext } from './listing-engine.js';
import type { ProductFacts } from './listing-facts.js';
import { siteProfileFor } from './site-profile.js';
import { DEFAULT_EBAY_CHANNEL_SETTINGS } from './channel-settings.js';
import type { DeliveryCostRow } from './delivery-costs.service.js';
import type { CategoryMapRow } from './categories.service.js';

const fixture = (name: string) => JSON.parse(readFileSync(resolve(process.cwd(), 'test/fixtures/ebay', name), 'utf8'));

const band = { id: 'band', kind: 'weight_band', maxWeightKg: '30.000', cost: '3.95', fulfilmentPolicyId: 'fp-band', supplierId: null, deletedAt: null } as unknown as DeliveryCostRow;
const supRow = { id: 'sup-row', kind: 'supplier', supplierId: 'sup-1', maxWeightKg: null, cost: '4.95', fulfilmentPolicyId: 'fp-sup', deletedAt: null } as unknown as DeliveryCostRow;

function ctx(over: Partial<EngineContext> = {}): EngineContext {
  const config = { siteProfile: { marketplaceId: 'EBAY_GB' } };
  const map = {
    categoryId: 'cat',
    ebayCategoryId: '155183',
    condition: 'NEW',
    defaultAspects: { Material: ['Cotton'] },
    sizeMap: { '2XL': 'XXL' },
    sizeAspectName: 'Size',
    aspects: [
      { name: 'Brand', required: true, usage: 'REQUIRED', mode: 'FREE_TEXT', enabledForVariations: false, cardinality: 'SINGLE', values: [] },
      { name: 'Size', required: false, usage: 'RECOMMENDED', mode: 'SELECTION_ONLY', enabledForVariations: true, cardinality: 'SINGLE', values: ['S', 'M', 'L', 'XL', 'XXL'] },
      { name: 'Colour', required: false, usage: 'RECOMMENDED', mode: 'FREE_TEXT', enabledForVariations: true, cardinality: 'SINGLE', values: [] },
    ],
  } as unknown as CategoryMapRow;
  return {
    channel: { channel: { id: 'ch', slug: 'ebay-test', config } as never, profile: siteProfileFor({ config }), settings: { ...DEFAULT_EBAY_CHANNEL_SETTINGS, paymentPolicyId: 'pay', returnPolicyId: 'ret' }, account: null, paused: false },
    scope: [{ level: 'everything', refId: '', action: 'include' }],
    rules: [
      { id: 'w', name: 'Warehouse', source: 'warehouse', minFreeStock: 2, maxPrice: 50, minPrice: null, maxSnapshotAgeHours: null, storeChannelId: null, supplierId: null, categoryId: null, brand: null, isActive: true },
      { id: 'd', name: 'Drop-ship', source: 'supplier', minFreeStock: 10, maxPrice: 50, minPrice: null, maxSnapshotAgeHours: 12, storeChannelId: null, supplierId: null, categoryId: null, brand: null, isActive: true },
    ],
    deliveryRows: [band, supRow],
    categoryMaps: new Map([['cat', map]]),
    locationKeys: { warehouse: { wh: 'wh-key' }, supplier: { 'sup-1': 'sup-key' } },
    publicImageBase: 'https://admin.example.com',
    supplierHandlingDays: new Map([['sup-1', 3]]),
    now: new Date('2026-12-07T10:00:00Z'),
    ...over,
  };
}

let n = 0;
function member(over: Partial<ProductFacts> = {}): ProductFacts {
  n++;
  return {
    productId: `p-${n}`,
    name: `Hoodie ${n}`,
    stockCode: `H-${n}`,
    groupId: 'g',
    brand: 'Gildan',
    ean: '5012345678900',
    mpn: null,
    weight: '0.500',
    attributes: null,
    categoryId: 'cat',
    categoryIds: ['cat'],
    images: [`https://img.example.com/${n}.jpg`],
    description: 'A hoodie',
    basePrice: '19.99',
    updatedAt: new Date(),
    supplierIds: [],
    storeChannelIds: [],
    warehouseFreeStock: 0,
    supplierFreeStock: 0,
    supplierSnapshotAgeHours: null,
    bestSupplier: null,
    dropshipSupplierIds: [],
    price: 19.99,
    cost: null,
    mode: 'auto',
    quantityCap: null,
    stockBuffer: null,
    skuDuplicate: false,
    deleted: false,
    ...over,
  };
}

function input(members: ProductFacts[], over: Partial<GroupInput> = {}): GroupInput {
  return {
    group: { id: 'g', name: 'Heavy Blend Hoodie', description: null, longDescription: '<p>Heavy blend.</p>', heroImageUrl: 'https://img.example.com/hero.jpg', galleryImageUrls: [], attributeAxes: ['size', 'colour'] },
    members,
    liveSingles: new Set(),
    elsewhere: new Set(),
    groupListings: [],
    ...over,
  };
}

const publishes = (parts: PartDecision[]) => parts.filter((p): p is Extract<PartDecision, { kind: 'publish' }> => p.kind === 'publish');

describe('group mapping', () => {
  it('a size-and-colour clothing group maps to the expected item group', () => {
    n = 0;
    const ms = [
      member({ attributes: { size: 'M', colour: 'Navy' }, warehouseFreeStock: 5 }),
      member({ attributes: { size: 'L', colour: 'Navy' }, warehouseFreeStock: 1 }),
      member({ attributes: { size: '2XL', colour: 'Black' }, warehouseFreeStock: 0 }),
    ];
    const d = decideGroup(input(ms), ctx());
    expect(d.mode).toBe('group');
    const [p] = publishes((d as { parts: PartDecision[] }).parts);
    expect(p!.plan.group).toEqual(fixture('group-clothing.json'));
    expect(p!.plan.variants.map((v) => [v.content.sku, v.content.quantity])).toEqual([
      ['H-3', 0],
      ['H-1', 5],
      ['H-2', 1],
    ]);
    expect(p!.plan.variants[0]!.content.inventoryItem.product?.aspects).toMatchObject({ Size: ['XXL'], Colour: ['Black'] });
  });

  it('a colour-only filament group maps to the expected item group', () => {
    n = 100;
    const ms = ['Red', 'Black', 'Galaxy Blue'].map((c, i) => member({ attributes: { colour: c }, warehouseFreeStock: i === 0 ? 3 : 0 }));
    const d = decideGroup(input(ms, { group: { id: 'g', name: 'PLA Basic 1.75mm 1kg', description: null, longDescription: 'Prints first time.', heroImageUrl: null, galleryImageUrls: [], attributeAxes: ['colour'] } }), ctx());
    const [p] = publishes((d as { parts: PartDecision[] }).parts);
    expect(p!.plan.group).toEqual(fixture('group-filament.json'));
  });
});

describe('group rules', () => {
  it('one variant over the threshold lists the group; the others appear at zero', () => {
    const ms = [member({ attributes: { size: 'S', colour: 'Red' }, warehouseFreeStock: 3 }), member({ attributes: { size: 'M', colour: 'Red' } }), member({ attributes: { size: 'L', colour: 'Red' } })];
    const d = decideGroup(input(ms), ctx()) as { mode: 'group'; parts: PartDecision[] };
    const [p] = publishes(d.parts);
    expect(p!.plan.variants).toHaveLength(3);
    expect(p!.plan.quantity).toBe(3);
  });

  it('with no variant over a threshold the group is not listed (singles path)', () => {
    const ms = [member({ attributes: { size: 'S', colour: 'Red' }, warehouseFreeStock: 1 }), member({ attributes: { size: 'M', colour: 'Red' }, warehouseFreeStock: 1 })];
    expect(decideGroup(input(ms), ctx()).mode).toBe('singles');
  });

  it('an unmapped size holds back one variant only', () => {
    const ms = [member({ attributes: { size: 'M', colour: 'Red' }, warehouseFreeStock: 5 }), member({ attributes: { size: '3XL', colour: 'Red' }, warehouseFreeStock: 5 }), member({ attributes: { size: 'L', colour: 'Red' }, warehouseFreeStock: 5 })];
    const [p] = publishes((decideGroup(input(ms), ctx()) as { parts: PartDecision[] }).parts);
    expect(p!.plan.variants.map((v) => v.axisValues.Size)).toEqual(['M', 'L']);
  });

  it('a variant priced outside every rule, out of scope or set to Never is left out', () => {
    const keep = member({ attributes: { size: 'M', colour: 'Red' }, warehouseFreeStock: 5 });
    const pricey = member({ attributes: { size: 'L', colour: 'Red' }, warehouseFreeStock: 5, price: 55 });
    const never = member({ attributes: { size: 'S', colour: 'Red' }, warehouseFreeStock: 5, mode: 'never' });
    const other = member({ attributes: { size: 'XL', colour: 'Red' }, warehouseFreeStock: 5 });
    const c = ctx({ scope: [{ level: 'everything', refId: '', action: 'include' }, { level: 'product', refId: other.productId, action: 'exclude' }] });
    const [p] = publishes((decideGroup(input([keep, pricey, never, other, member({ attributes: { size: 'S', colour: 'Blue' }, warehouseFreeStock: 3 })]), c) as { parts: PartDecision[] }).parts);
    expect(p!.plan.variants.map((v) => v.productId)).not.toContain(pricey.productId);
    expect(p!.plan.variants.map((v) => v.productId)).not.toContain(never.productId);
    expect(p!.plan.variants.map((v) => v.productId)).not.toContain(other.productId);
    expect(p!.plan.variants.map((v) => v.productId)).toContain(keep.productId);
  });

  it('members listed singly are not silently converted', () => {
    const ms = [member({ attributes: { size: 'M', colour: 'Red' }, warehouseFreeStock: 5 }), member({ attributes: { size: 'L', colour: 'Red' }, warehouseFreeStock: 5 })];
    const d = decideGroup(input(ms, { liveSingles: new Set([ms[0]!.productId]) }), ctx());
    expect(d).toMatchObject({ mode: 'singles', reason: expect.stringContaining('not converted') });
  });
});

describe('postage for a mixed group', () => {
  it('chooses the slower, dearer source for the whole listing', () => {
    const wh = member({ attributes: { size: 'M', colour: 'Red' }, warehouseFreeStock: 5 });
    const ds = member({ attributes: { size: 'L', colour: 'Red' }, supplierFreeStock: 40, supplierSnapshotAgeHours: 1, bestSupplier: { supplierId: 'sup-1', cost: 8 }, dropshipSupplierIds: ['sup-1'], supplierIds: ['sup-1'] });
    const [p] = publishes((decideGroup(input([wh, ds]), ctx()) as { parts: PartDecision[] }).parts);
    expect(p!.plan.deliveryCostId).toBe('sup-row');
    for (const v of p!.plan.variants) {
      expect(v.content.offer.listingPolicies?.fulfillmentPolicyId).toBe('fp-sup');
      expect(v.content.offer.merchantLocationKey).toBe('sup-key');
    }
  });
});

describe('splitting', () => {
  it('251 variants split into two listings; adding a colour afterwards moves nothing', () => {
    // 26 colours × 10 sizes = 260 > 250.
    const colours = Array.from({ length: 26 }, (_, i) => `Colour ${String.fromCharCode(65 + i)}`);
    const vs = colours.flatMap((c) => Array.from({ length: 10 }, (_, s) => ({ productId: `${c}-${s}`, colour: c })));
    const parts = splitByColour(vs, 250, new Map());
    expect([...parts.keys()]).toEqual(['', 'p2']);
    expect(parts.get('')!.length).toBe(250);
    expect(parts.get('p2')!.length).toBe(10);
    // Remember where everything went, then add a colour that sorts first.
    const homes = new Map<string, string>();
    for (const [k, list] of parts) for (const v of list) homes.set(v.productId, k);
    const more = [...Array.from({ length: 10 }, (_, s) => ({ productId: `AAA-${s}`, colour: 'Aardvark' })), ...vs];
    const again = splitByColour(more, 250, homes);
    for (const v of vs) {
      const now = [...again].find(([, list]) => list.some((x) => x.productId === v.productId))![0];
      expect(now).toBe(homes.get(v.productId));
    }
    expect(again.get('p2')!.some((v) => v.colour === 'Aardvark')).toBe(true);
  });

  it('is deterministic', () => {
    const vs = Array.from({ length: 30 }, (_, i) => ({ productId: `x${i}`, colour: `C${i % 7}` }));
    const sets = (m: Map<string, Array<{ productId: string }>>) => [...m].map(([k, l]) => [k, l.map((x) => x.productId).sort()]);
    expect(sets(splitByColour(vs, 10, new Map()))).toEqual(sets(splitByColour([...vs].reverse(), 10, new Map())));
  });
});

describe('a member moving in from another group', () => {
  it('counts towards the two-variant minimum, so the other member is not listed singly meanwhile', () => {
    const d = member({ attributes: { size: 'M', colour: 'Green' }, warehouseFreeStock: 5 });
    const b = member({ attributes: { size: 'L', colour: 'Red' }, warehouseFreeStock: 5 });
    const out = decideGroup(input([d, b], { elsewhere: new Set([b.productId]) }), ctx());
    expect(out.mode).toBe('group');
    const [p] = publishes((out as { parts: PartDecision[] }).parts);
    expect(p!.plan.variants.map((v) => v.productId)).toEqual([d.productId]);
  });
});
