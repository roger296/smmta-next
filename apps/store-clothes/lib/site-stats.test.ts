import { describe, expect, it } from 'vitest';
import { arrivalOf, orderBatch, type SiteEvent } from './site-stats';

describe('arrivalOf', () => {
  it('reads an email link’s tags and send id', () => {
    expect(
      arrivalOf('https://shop.example.com/shop/jacket?colour=black&utm_source=email&utm_medium=marketing&utm_campaign=c1&eid=1ba4b8cd-8cd1-44e2-9801-37650cff9726', ''),
    ).toEqual({ utmSource: 'email', utmMedium: 'marketing', utmCampaign: 'c1', eid: '1ba4b8cd-8cd1-44e2-9801-37650cff9726' });
  });

  it('keeps another site as the referrer, never our own pages', () => {
    expect(arrivalOf('https://shop.example.com/', 'https://www.google.co.uk/')).toEqual({ referrer: 'https://www.google.co.uk/' });
    expect(arrivalOf('https://shop.example.com/cart', 'https://shop.example.com/shop')).toEqual({});
    expect(arrivalOf('https://shop.example.com/', 'not a url')).toEqual({});
  });
});

describe('orderBatch', () => {
  it('puts the page view first so the visit’s source is known before the product view', () => {
    const batch: SiteEvent[] = [
      { kind: 'product_view', path: '/p', productId: 'x' },
      { kind: 'page_view', path: '/p', eid: 'e' },
      { kind: 'add_to_cart', path: '/p', productId: 'x' },
    ];
    expect(orderBatch(batch).map((e) => e.kind)).toEqual(['page_view', 'product_view', 'add_to_cart']);
  });
});
