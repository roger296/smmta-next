import { describe, expect, it } from 'vitest';
import { composeSms, smsLength } from './sms';

describe('SMS length and wording (as the API counts them)', () => {
  it('counts GSM-7 and UCS-2 parts', () => {
    expect(smsLength('a'.repeat(160))).toMatchObject({ encoding: 'GSM-7', segments: 1 });
    expect(smsLength('a'.repeat(161))).toMatchObject({ segments: 2 });
    expect(smsLength('€'.repeat(80))).toMatchObject({ units: 160, segments: 1 });
    expect(smsLength('Hi 😀')).toMatchObject({ encoding: 'UCS-2', segments: 1 });
  });
  it('names the shop and adds the STOP line to marketing', () => {
    expect(composeSms('CleverDeals Clothes Shop', 'New hoodies in', true)).toBe('CleverDeals Clothes Shop: New hoodies in Reply STOP to opt out');
    expect(composeSms('CleverDeals Clothes Shop', 'Your order is on its way', false)).toBe('CleverDeals Clothes Shop: Your order is on its way');
  });
});
