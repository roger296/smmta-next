import { describe, expect, it } from 'vitest';
import { bringsSource, cleanPath, deviceOf, isBot, isCheckoutReturn, referrerHost, sourceOf, uuidOrNull } from './classify.js';

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID_TABLET = 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

describe('bots', () => {
  it('drops crawlers, previews, scripts and empty browsers; keeps real ones', () => {
    for (const ua of ['Googlebot/2.1 (+http://www.google.com/bot.html)', 'Mozilla/5.0 (compatible; bingbot/2.0)', 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)', 'curl/8.5.0', 'python-requests/2.31', 'Mozilla/5.0 HeadlessChrome/120.0 Safari/537.36', '', null]) {
      expect(isBot(ua)).toBe(true);
    }
    expect(isBot(CHROME)).toBe(false);
    expect(isBot(IPHONE)).toBe(false);
  });
});

describe('device', () => {
  it('tells phones, tablets and computers apart', () => {
    expect(deviceOf(IPHONE)).toBe('mobile');
    expect(deviceOf(IPAD)).toBe('tablet');
    expect(deviceOf(ANDROID_TABLET)).toBe('tablet');
    expect(deviceOf(CHROME)).toBe('desktop');
  });
});

describe('source', () => {
  it('an email click is email, whatever the referrer', () => {
    expect(sourceOf({ eid: '1ba4b8cd-8cd1-44e2-9801-37650cff9726' })).toBe('email');
    expect(sourceOf({ utmSource: 'email', utmMedium: 'marketing' })).toBe('email');
    expect(sourceOf({ referrer: 'https://mail.google.com/mail/u/0/' })).toBe('email');
  });
  it('search, social, paid, other sites and direct', () => {
    expect(sourceOf({ referrer: 'https://www.google.co.uk/' })).toBe('search');
    expect(sourceOf({ referrer: 'https://duckduckgo.com/' })).toBe('search');
    expect(sourceOf({ referrer: 'https://l.facebook.com/l.php?u=x' })).toBe('social');
    expect(sourceOf({ referrer: 'https://t.co/abc' })).toBe('social');
    expect(sourceOf({ utmMedium: 'cpc', referrer: 'https://www.google.com/' })).toBe('paid');
    expect(sourceOf({ referrer: 'https://forum.example.org/thread/1' })).toBe('referral');
    expect(sourceOf({})).toBe('direct');
  });
  it('only a tagged or referred page resets the visit', () => {
    expect(bringsSource({})).toBe(false);
    expect(bringsSource({ referrer: 'not a url' })).toBe(false);
    expect(bringsSource({ referrer: 'https://www.google.com/' })).toBe(true);
    expect(bringsSource({ utmCampaign: 'x' })).toBe(true);
  });
  it('coming back from paying (Mollie, a bank card check, or onto a checkout page) is not a new source', () => {
    expect(isCheckoutReturn('https://www.mollie.com/checkout/credit-card/embedded/abc')).toBe(true);
    expect(isCheckoutReturn('https://pay.mollie.com/x')).toBe(true);
    expect(isCheckoutReturn('https://acs.cardinalcommerce.com/3ds')).toBe(true);
    expect(isCheckoutReturn('https://www.google.co.uk/')).toBe(false);
    expect(isCheckoutReturn('https://notmollie.com/')).toBe(false);
    expect(bringsSource({ referrer: 'https://www.mollie.com/checkout/x' }, '/checkout/return')).toBe(false);
    expect(bringsSource({ referrer: 'https://www.mollie.com/checkout/x' }, '/')).toBe(false);
    // An unknown bank's page landing on the shop's return or confirmation page: still the payment step.
    expect(bringsSource({ referrer: 'https://3ds.somebank.example/verify' }, '/checkout/return?id=1')).toBe(false);
    expect(bringsSource({ referrer: 'https://3ds.somebank.example/verify' }, '/confirmation/abc')).toBe(false);
    // Campaign tags still win, and a real site landing on a product page still counts.
    expect(bringsSource({ eid: 'e', referrer: 'https://www.mollie.com/' }, '/checkout/return')).toBe(true);
    expect(bringsSource({ referrer: 'https://forum.example.org/' }, '/shop/jacket')).toBe(true);
  });
});

describe('cleaning', () => {
  it('keeps paths without their query, hosts without www, and only real uuids', () => {
    expect(cleanPath('/shop/ralawise-r233m?colour=black&eid=abc#top')).toBe('/shop/ralawise-r233m');
    expect(cleanPath('shop')).toBe('/shop');
    expect(cleanPath('x'.repeat(600)).length).toBe(512);
    expect(referrerHost('https://www.Google.com/search?q=hi')).toBe('google.com');
    expect(referrerHost('javascript:alert(1)')).toBeNull();
    expect(uuidOrNull('1BA4B8CD-8CD1-44E2-9801-37650CFF9726')).toBe('1ba4b8cd-8cd1-44e2-9801-37650cff9726');
    expect(uuidOrNull("1' or 1=1")).toBeNull();
  });
});
