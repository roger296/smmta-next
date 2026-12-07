/** Section 4, pure parts: scope, rules, hysteresis, readiness, life cycle, content. */
import { describe, expect, it } from 'vitest';
import { resolveScope, type ScopeEntry, type ScopeFacts } from './scope.js';
import { DEFAULT_RULES, evaluateRules, rulePasses, type ListingRule, type RuleFacts } from './rules.js';
import { readinessReasons, type ReadinessInput } from './readiness.js';
import { ALL_READINESS_CHECKS } from './site-profile.js';
import { assertTransition, canTransition, LISTING_STATES, ListingTransitionError } from './lifecycle.js';
import { cutTitle, imageUrls, sanitiseHtml, validGtin } from './content.js';

const facts: ScopeFacts = {
  productId: 'p1',
  groupId: 'g1',
  brand: 'Gildan',
  categoryIds: ['cat-hoodies', 'cat-tops'],
  supplierIds: ['sup-1'],
  storeChannelIds: ['store-clothes'],
};
const inc = (level: ScopeEntry['level'], refId: string): ScopeEntry => ({ level, refId, action: 'include' });
const exc = (level: ScopeEntry['level'], refId: string): ScopeEntry => ({ level, refId, action: 'exclude' });

describe('scope', () => {
  it('no entries means nothing is in scope', () => {
    expect(resolveScope(facts, []).inScope).toBe(false);
  });

  it.each([
    ['everything', inc('everything', '')],
    ['store', inc('store', 'store-clothes')],
    ['supplier', inc('supplier', 'sup-1')],
    ['category (the product’s own)', inc('category', 'cat-hoodies')],
    ['category (the parent covers sub-categories)', inc('category', 'cat-tops')],
    ['brand (case ignored)', inc('brand', 'gildan')],
    ['group', inc('group', 'g1')],
    ['product', inc('product', 'p1')],
  ])('an include at the %s level brings it in', (_n, e) => {
    expect(resolveScope(facts, [e]).inScope).toBe(true);
  });

  it.each([['everything'], ['store'], ['supplier'], ['category'], ['brand'], ['group'], ['product']] as const)('a non-matching %s entry does not', (level) => {
    expect(resolveScope(facts, [inc(level, level === 'everything' ? 'x' : 'other')]).inScope).toBe(false);
  });

  // Precedence: product > group > brand > category > supplier > store > everything.
  const order = ['product', 'group', 'brand', 'category', 'supplier', 'store', 'everything'] as const;
  const ref: Record<(typeof order)[number], string> = { product: 'p1', group: 'g1', brand: 'Gildan', category: 'cat-hoodies', supplier: 'sup-1', store: 'store-clothes', everything: '' };
  for (let i = 0; i < order.length; i++) {
    for (let j = i + 1; j < order.length; j++) {
      const specific = order[i]!;
      const general = order[j]!;
      it(`${specific} beats ${general}`, () => {
        expect(resolveScope(facts, [exc(general, ref[general]), inc(specific, ref[specific])])).toMatchObject({ inScope: true, level: specific });
        expect(resolveScope(facts, [inc(general, ref[general]), exc(specific, ref[specific])])).toMatchObject({ inScope: false, level: specific });
      });
    }
  }

  it.each(order)('at the %s level an exclusion beats an inclusion', (level) => {
    expect(resolveScope(facts, [inc(level, ref[level]), exc(level, ref[level])]).inScope).toBe(false);
  });

  it('inactive entries are ignored', () => {
    expect(resolveScope(facts, [{ ...inc('everything', ''), isActive: false }]).inScope).toBe(false);
  });

  it('a product in no store is not covered by a store entry', () => {
    expect(resolveScope({ ...facts, storeChannelIds: [] }, [inc('store', 'store-clothes')]).inScope).toBe(false);
  });
});

const rule = (over: Partial<ListingRule> = {}): ListingRule => ({ id: 'r', name: 'Warehouse', source: 'warehouse', minFreeStock: 2, maxPrice: 50, minPrice: null, maxSnapshotAgeHours: null, storeChannelId: null, supplierId: null, categoryId: null, brand: null, isActive: true, ...over });
const rf = (over: Partial<RuleFacts> = {}): RuleFacts => ({ warehouseFreeStock: 0, supplierFreeStock: 0, price: 20, supplierSnapshotAgeHours: null, storeChannelIds: [], supplierIds: [], categoryIds: [], brand: null, alreadyListed: false, ...over });
const dropship = rule({ id: 'd', name: 'Drop-ship', source: 'supplier', minFreeStock: 10, maxSnapshotAgeHours: 12 });

describe('rules', () => {
  it('"over 10": 10 fails, 11 passes', () => {
    expect(rulePasses(dropship, rf({ supplierFreeStock: 10, supplierSnapshotAgeHours: 1 }))).toBe(false);
    expect(rulePasses(dropship, rf({ supplierFreeStock: 11, supplierSnapshotAgeHours: 1 }))).toBe(true);
  });

  it('"over 2": 2 fails, 3 passes', () => {
    expect(rulePasses(rule(), rf({ warehouseFreeStock: 2 }))).toBe(false);
    expect(rulePasses(rule(), rf({ warehouseFreeStock: 3 }))).toBe(true);
  });

  it('price under 50: 49.99 passes, 50.00 fails; no price fails', () => {
    expect(rulePasses(rule(), rf({ warehouseFreeStock: 5, price: 49.99 }))).toBe(true);
    expect(rulePasses(rule(), rf({ warehouseFreeStock: 5, price: 50 }))).toBe(false);
    expect(rulePasses(rule(), rf({ warehouseFreeStock: 5, price: null }))).toBe(false);
    expect(rulePasses(rule({ minPrice: 5 }), rf({ warehouseFreeStock: 5, price: 4.99 }))).toBe(false);
  });

  it('snapshot age either side of 12 hours', () => {
    expect(rulePasses(dropship, rf({ supplierFreeStock: 50, supplierSnapshotAgeHours: 11.99 }))).toBe(true);
    expect(rulePasses(dropship, rf({ supplierFreeStock: 50, supplierSnapshotAgeHours: 12 }))).toBe(false);
    expect(rulePasses(dropship, rf({ supplierFreeStock: 50, supplierSnapshotAgeHours: null }))).toBe(false);
  });

  it('narrowing by store, supplier, brand and category', () => {
    const base = rf({ warehouseFreeStock: 5 });
    expect(rulePasses(rule({ storeChannelId: 's1' }), base)).toBe(false);
    expect(rulePasses(rule({ storeChannelId: 's1' }), { ...base, storeChannelIds: ['s1'] })).toBe(true);
    expect(rulePasses(rule({ supplierId: 'x' }), { ...base, supplierIds: ['x'] })).toBe(true);
    expect(rulePasses(rule({ supplierId: 'x' }), base)).toBe(false);
    expect(rulePasses(rule({ brand: 'Gildan' }), { ...base, brand: 'gildan ' })).toBe(true);
    expect(rulePasses(rule({ brand: 'Gildan' }), { ...base, brand: 'Uneek' })).toBe(false);
    expect(rulePasses(rule({ categoryId: 'c' }), { ...base, categoryIds: ['c'] })).toBe(true);
    expect(rulePasses(rule({ categoryId: 'c' }), base)).toBe(false);
  });

  it('hysteresis: a listed product at stock 10 stays listed; price still decides', () => {
    expect(rulePasses(dropship, rf({ supplierFreeStock: 10, alreadyListed: true }))).toBe(true);
    expect(rulePasses(dropship, rf({ supplierFreeStock: 0, supplierSnapshotAgeHours: 40, alreadyListed: true }))).toBe(true);
    expect(rulePasses(dropship, rf({ supplierFreeStock: 10, alreadyListed: true, price: 60 }))).toBe(false);
  });

  it('any one rule is enough; inactive rules do nothing', () => {
    expect(evaluateRules([rule({ isActive: false })], rf({ warehouseFreeStock: 5 })).passes).toBe(false);
    expect(evaluateRules([rule(), dropship], rf({ supplierFreeStock: 11, supplierSnapshotAgeHours: 1 }))).toMatchObject({ passes: true, ruleId: 'd' });
  });

  it('the defaults reproduce the original criteria', () => {
    expect(DEFAULT_RULES.map((r) => [r.source, r.minFreeStock, r.maxPrice, r.maxSnapshotAgeHours])).toEqual([
      ['warehouse', 2, 50, null],
      ['supplier', 10, 50, 12],
    ]);
  });
});

const ready = (over: Partial<ReadinessInput> = {}): ReadinessInput => ({
  checks: ALL_READINESS_CHECKS,
  stockCode: 'ABC-1',
  sku: 'ABC-1',
  skuDuplicate: false,
  maxSkuLength: 50,
  images: ['https://img.example.com/a.jpg'],
  brand: 'Gildan',
  ean: '5012345678900',
  mpn: null,
  deliveryProblem: null,
  categoryMapped: true,
  missingAspects: [],
  title: 'A hoodie',
  description: '<p>Warm</p>',
  price: 20,
  cost: null,
  minMarginPercent: null,
  vatRatePercent: 20,
  size: null,
  sizeMapped: true,
  channelProblems: [],
  ...over,
});

describe('readiness', () => {
  it('a complete product is ready', () => {
    expect(readinessReasons(ready())).toEqual([]);
  });

  it.each<[string, Partial<ReadinessInput>, string]>([
    ['no stock code', { stockCode: null, sku: null }, 'sku'],
    ['SKU too long', { sku: 'x'.repeat(51) }, 'sku'],
    ['duplicate stock code', { skuDuplicate: true }, 'sku'],
    ['no image', { images: [] }, 'image'],
    ['no brand', { brand: null }, 'identifiers'],
    ['no barcode or MPN', { ean: 'Not available', mpn: null }, 'identifiers'],
    ['no delivery cost', { deliveryProblem: 'no weight' }, 'delivery_cost'],
    ['category not mapped', { categoryMapped: false }, 'category'],
    ['missing specifics', { missingAspects: ['Material'] }, 'category'],
    ['no title', { title: '' }, 'title'],
    ['no description', { description: '' }, 'description'],
    ['price zero', { price: 0 }, 'price'],
    ['not offered', { price: null }, 'price'],
    ['below the margin floor', { minMarginPercent: 30, cost: 15, price: 20 }, 'margin'],
    ['unmapped size', { size: '3XL', sizeMapped: false }, 'size'],
    ['channel set-up', { channelProblems: ['no payment policy chosen'] }, 'channel'],
  ])('%s', (_n, over, check) => {
    const reasons = readinessReasons(ready(over));
    expect(reasons.map((r) => r.check)).toEqual([check]);
  });

  it('an MPN stands in for a barcode', () => {
    expect(readinessReasons(ready({ ean: null, mpn: 'G185' }))).toEqual([]);
  });

  it('the margin check is off while no floor is set', () => {
    expect(readinessReasons(ready({ minMarginPercent: null, cost: 19, price: 20 }))).toEqual([]);
  });

  it('several reasons are all reported', () => {
    const reasons = readinessReasons(ready({ images: [], brand: null, description: '', deliveryProblem: 'above heaviest band' }));
    expect(reasons.map((r) => r.check)).toEqual(['image', 'identifiers', 'delivery_cost', 'description']);
  });

  it('checks not in the site profile are skipped', () => {
    expect(readinessReasons(ready({ checks: ['sku'], images: [] }))).toEqual([]);
  });
});

describe('life cycle', () => {
  it.each([
    ['not_eligible', 'queued'],
    ['not_eligible', 'not_ready'],
    ['not_ready', 'queued'],
    ['queued', 'active'],
    ['queued', 'out_of_stock'],
    ['queued', 'error'],
    ['queued', 'ended'],
    ['active', 'out_of_stock'],
    ['out_of_stock', 'active'],
    ['active', 'queued'],
    ['active', 'ended'],
    ['error', 'queued'],
    ['ended', 'queued'],
  ] as const)('%s → %s is allowed', (a, b) => {
    expect(canTransition(a, b)).toBe(true);
  });

  it.each([
    ['active', 'not_eligible'],
    ['active', 'not_ready'],
    ['ended', 'active'],
    ['not_eligible', 'active'],
    ['not_ready', 'ended'],
  ] as const)('%s → %s is refused', (a, b) => {
    expect(() => assertTransition(a, b)).toThrow(ListingTransitionError);
  });

  it('every state may stay as it is', () => {
    for (const s of LISTING_STATES) expect(canTransition(s, s)).toBe(true);
  });
});

describe('content', () => {
  it('cuts the title at a word boundary within 80 characters', () => {
    const t = cutTitle('Gildan Heavy Blend Adult Hooded Sweatshirt Unisex Hoodie With Front Pocket And Drawcord Navy XL', 80);
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t).toBe('Gildan Heavy Blend Adult Hooded Sweatshirt Unisex Hoodie With Front Pocket And');
    expect(cutTitle('Short name', 80)).toBe('Short name');
    expect(cutTitle('x'.repeat(100), 80)).toHaveLength(80);
  });

  it('makes image addresses absolute https and drops the rest', () => {
    expect(imageUrls(['/uploads/a.jpg', 'http://insecure.example.com/b.jpg', 'https://cdn.example.com/c.jpg', 'https://cdn.example.com/c.jpg', 'not a url', null], 'https://admin.example.com')).toEqual([
      'https://admin.example.com/uploads/a.jpg',
      'https://cdn.example.com/c.jpg',
    ]);
    expect(imageUrls(Array.from({ length: 30 }, (_, i) => `https://x.example.com/${i}.jpg`), '')).toHaveLength(24);
  });

  it('sanitises the description', () => {
    expect(sanitiseHtml('<p onclick="x()">Hi <script>alert(1)</script><b style="c">there</b></p><iframe src=x></iframe>')).toBe('<p>Hi <b>there</b></p>');
    expect(sanitiseHtml('Line one\nline two\n\nPara two & more')).toBe('<p>Line one<br>line two</p><p>Para two &amp; more</p>');
    expect(sanitiseHtml(null)).toBe('');
  });

  it('accepts barcodes of GTIN lengths only', () => {
    expect(validGtin('5012345678900')).toBe('5012345678900');
    expect(validGtin('Not available')).toBeNull();
    expect(validGtin('12345')).toBeNull();
  });
});

import { contentSource } from './listing-engine.js';

describe('where a listing ships from', () => {
  it('warehouse while it has stock, else a supplier with stock', () => {
    expect(contentSource({ warehouseFreeStock: 1, supplierFreeStock: 50, dropshipSupplierIds: ['s'] })).toBe('WAREHOUSE');
    expect(contentSource({ warehouseFreeStock: 0, supplierFreeStock: 50, dropshipSupplierIds: ['s'] })).toBe('SUPPLIER');
  });

  it('with no stock anywhere, keeps to the product’s kind instead of flipping to a supplier it does not have', () => {
    expect(contentSource({ warehouseFreeStock: 0, supplierFreeStock: 0, dropshipSupplierIds: [] })).toBe('WAREHOUSE');
    expect(contentSource({ warehouseFreeStock: 0, supplierFreeStock: 0, dropshipSupplierIds: ['s'] })).toBe('SUPPLIER');
  });
});
