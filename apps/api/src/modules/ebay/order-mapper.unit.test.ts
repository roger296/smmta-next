/** Section 7, pure: the eBay order mapper against a fixture and its variations. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EbayOrder } from '../../integrations/ebay/index.js';
import { mapEbayOrder, vatRateFor, EbayOrderMappingError } from './order-mapper.js';
import { siteProfileFor } from './site-profile.js';

const profile = siteProfileFor({ config: { siteProfile: { marketplaceId: 'EBAY_GB' } } });
const base = (): EbayOrder => JSON.parse(readFileSync(resolve(process.cwd(), 'test/fixtures/ebay/order-basic.json'), 'utf8'));

describe('mapEbayOrder', () => {
  it('one line: buyer, address, phone, dispatch-by, currency and postage', () => {
    const m = mapEbayOrder(base(), profile);
    expect(m).toMatchObject({
      ebayOrderId: '21-12345-67890',
      marketplaceId: 'EBAY_GB',
      currency: 'GBP',
      orderDate: '2026-12-06',
      paid: true,
      buyerUsername: 'maker_jo_123',
      name: 'Jo Maker',
      phone: '07700 900123',
      deliveryCharge: 3.95,
      taxCollectedByEbay: false,
      overseas: false,
      viaInternationalHub: false,
    });
    expect(m.address).toEqual({ contactName: 'Jo Maker', phone: '07700 900123', line1: '12 Example Street', line2: 'Flat 3', city: 'Leeds', region: 'West Yorkshire', postCode: 'LS1 4AP', country: 'GB' });
    expect(m.shipBy?.toISOString()).toBe('2026-12-08T23:59:59.000Z');
    expect(m.lines).toEqual([{ lineItemId: '10077665544', sku: 'FIXTURE-SKU-1', title: 'PLA Basic 1.75mm 1kg Black', quantity: 2, lineGross: 39.98, unitGross: 19.99 }]);
  });

  it('several lines, the earliest dispatch-by wins', () => {
    const o = base();
    o.lineItems.push({ ...o.lineItems[0]!, lineItemId: '2', sku: 'FIXTURE-SKU-2', quantity: 1, lineItemCost: { value: '12.50', currency: 'GBP' }, lineItemFulfillmentInstructions: { shipByDate: '2026-12-07T23:59:59.000Z' } });
    const m = mapEbayOrder(o, profile);
    expect(m.lines.map((l) => [l.sku, l.quantity, l.unitGross])).toEqual([
      ['FIXTURE-SKU-1', 2, 19.99],
      ['FIXTURE-SKU-2', 1, 12.5],
    ]);
    expect(m.shipBy?.toISOString()).toBe('2026-12-07T23:59:59.000Z');
  });

  it('a variation keeps its own SKU', () => {
    const o = base();
    o.lineItems[0] = { ...o.lineItems[0]!, sku: 'HOODIE-NAVY-XL', variationAspects: [{ name: 'Size', value: 'XL' }, { name: 'Colour', value: 'Navy' }] };
    expect(mapEbayOrder(o, profile).lines[0]!.sku).toBe('HOODIE-NAVY-XL');
  });

  it('a discount: the price paid after the promotion', () => {
    const o = base();
    o.lineItems[0] = { ...o.lineItems[0]!, quantity: 3, lineItemCost: { value: '59.97', currency: 'GBP' }, discountedLineItemCost: { value: '50.00', currency: 'GBP' } };
    const l = mapEbayOrder(o, profile).lines[0]!;
    expect(l.lineGross).toBe(50);
    expect(l.unitGross).toBe(16.67);
  });

  it('a postage discount is taken off the delivery charge', () => {
    const o = base();
    o.pricingSummary!.deliveryDiscount = { value: '1.00', currency: 'GBP' };
    expect(mapEbayOrder(o, profile).deliveryCharge).toBe(2.95);
  });

  it('an overseas address, and eBay International Shipping, are flagged', () => {
    const o = base();
    o.fulfillmentStartInstructions![0]!.shippingStep!.shipTo!.contactAddress!.countryCode = 'IE';
    expect(mapEbayOrder(o, profile)).toMatchObject({ overseas: true, countryCode: 'IE', viaInternationalHub: false });
    const hub = base();
    hub.program = { ebayInternationalShipping: { returnsManagedBy: 'EBAY' } };
    expect(mapEbayOrder(hub, profile)).toMatchObject({ overseas: true, viaInternationalHub: true });
  });

  it('no email address is allowed', () => {
    const o = base();
    delete o.fulfillmentStartInstructions![0]!.shippingStep!.shipTo!.email;
    delete o.buyer!.buyerRegistrationAddress;
    expect(mapEbayOrder(o, profile).email).toBeNull();
  });

  it('an unpaid order says so; an order with no lines is refused', () => {
    const o = base();
    o.orderPaymentStatus = 'PENDING';
    expect(mapEbayOrder(o, profile).paid).toBe(false);
    expect(() => mapEbayOrder({ ...base(), lineItems: [] }, profile)).toThrow(EbayOrderMappingError);
  });

  it('tax eBay collected is read from the order', () => {
    const o = base();
    o.ebayCollectAndRemitTax = true;
    expect(mapEbayOrder(o, profile).taxCollectedByEbay).toBe(true);
  });
});

describe('vatRateFor (B10)', () => {
  it('standard, or zero for a category on the zero-rated list (a parent counts)', () => {
    const ch = { zeroRatedCategoryIds: ['kids'], standardRatePercent: profile.vat.standardRatePercent };
    expect(vatRateFor({ categoryIds: ['tops'] }, ch)).toBe(profile.vat.standardRatePercent);
    expect(vatRateFor({ categoryIds: ['kids-tees', 'kids'] }, ch)).toBe(0);
  });
});
