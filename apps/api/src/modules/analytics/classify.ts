/**
 * Store Analytics: the pure parts of collecting an event (docs/ANALYTICS.md).
 * No database here, so all of it is unit-tested.
 */
import type { WebSource } from '../../db/schema/analytics.js';

/** Crawlers, link previews, monitors and scripts: never counted. */
const BOT = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|embedly|monitor|uptime|curl|wget|python|axios|node-fetch|go-http|java\/|okhttp|scrapy|httpclient/i;

export function isBot(userAgent: string | null | undefined): boolean {
  if (!userAgent || userAgent.length < 20) return true;
  return BOT.test(userAgent);
}

export function deviceOf(userAgent: string): 'mobile' | 'tablet' | 'desktop' {
  if (/ipad|tablet|kindle|silk|playbook|(android(?!.*mobile))/i.test(userAgent)) return 'tablet';
  if (/mobi|iphone|ipod|android|windows phone|blackberry|opera mini/i.test(userAgent)) return 'mobile';
  return 'desktop';
}

const SEARCH = /(^|\.)(google|bing|duckduckgo|yahoo|ecosia|baidu|yandex|startpage|qwant|brave|search\.aol)\./i;
const SOCIAL = /(^|\.)(facebook|fb|instagram|t\.co|x\.com|twitter|linkedin|lnkd\.in|pinterest|tiktok|reddit|youtube|youtu\.be|whatsapp|threads|snapchat|tumblr)(\.|$)/i;
const WEBMAIL = /(^|\.)(mail\.google|outlook\.live|outlook\.office|mail\.yahoo|mail\.aol|webmail)\./i;

export interface Arrival {
  referrer?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  eid?: string | null;
}

/** The host of a referrer URL, lower case and without "www.", or null. */
export function referrerHost(referrer: string | null | undefined): string | null {
  if (!referrer) return null;
  try {
    const u = new URL(referrer);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.toLowerCase().replace(/^www\./, '').slice(0, 255) || null;
  } catch {
    return null;
  }
}

/**
 * Where a visit came from. Campaign tags win over the referrer (an email
 * click arrives from a webmail page, or with no referrer at all).
 */
export function sourceOf(a: Arrival): WebSource {
  const medium = a.utmMedium?.toLowerCase() ?? '';
  const src = a.utmSource?.toLowerCase() ?? '';
  if (a.eid || src === 'email' || medium === 'email' || medium === 'newsletter') return 'email';
  if (/^(cpc|ppc|paid|paidsearch|paid_social|display|cpm)$/.test(medium)) return 'paid';
  if (medium === 'social' || medium === 'social-media') return 'social';
  if (medium === 'organic') return 'search';
  const host = referrerHost(a.referrer);
  if (host) {
    if (WEBMAIL.test(host)) return 'email';
    if (SEARCH.test(host)) return 'search';
    if (SOCIAL.test(host)) return 'social';
    return 'referral';
  }
  if (src) return 'referral';
  return 'direct';
}

/** True when the page itself brings a source (tags or an outside referrer), so the visit's source is reset. */
export function bringsSource(a: Arrival): boolean {
  return !!(a.eid || a.utmSource || a.utmMedium || a.utmCampaign || referrerHost(a.referrer));
}

/** A path as we keep it: no query string or fragment, at most 512 characters. */
export function cleanPath(path: string): string {
  const p = path.split(/[?#]/)[0] || '/';
  return (p.startsWith('/') ? p : `/${p}`).slice(0, 512);
}

export function clip(v: string | null | undefined, n = 120): string | null {
  const t = v?.trim();
  return t ? t.slice(0, n) : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuidOrNull(v: string | null | undefined): string | null {
  return v && UUID.test(v) ? v.toLowerCase() : null;
}
