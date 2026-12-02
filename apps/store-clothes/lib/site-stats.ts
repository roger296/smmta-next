/**
 * Store Analytics: this shop's own visitor counting (docs/ANALYTICS.md in the
 * repo). Client-safe.
 *
 * Nothing is stored on the visitor's device and no cookie is set: the API
 * counts a visitor by a hash of their address and browser that changes every
 * day. A visitor who turns on Global Privacy Control, or opts out on the
 * privacy page (remembered in localStorage — storing that choice is strictly
 * necessary), sends nothing.
 *
 * Events in the same moment go in one request, the page view first, so the
 * visit's source (an email link, Google…) is known before the product view
 * that page holds.
 */

export type SiteEventKind = 'page_view' | 'product_view' | 'add_to_cart' | 'purchase';

export interface SiteEvent {
  kind: SiteEventKind;
  path: string;
  productId?: string;
  groupId?: string;
  orderId?: string;
  referrer?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  eid?: string;
}

export const SITE_STATS_OPT_OUT_KEY = 'site_stats_opt_out';
export const COLLECT_URL = '/api/collect';
const FLUSH_MS = 50;

export function isOptedOut(): boolean {
  if (typeof window === 'undefined') return true;
  if ((navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true) return true;
  try {
    return window.localStorage.getItem(SITE_STATS_OPT_OUT_KEY) === '1';
  } catch {
    return false;
  }
}

export function setOptedOut(out: boolean): void {
  try {
    if (out) window.localStorage.setItem(SITE_STATS_OPT_OUT_KEY, '1');
    else window.localStorage.removeItem(SITE_STATS_OPT_OUT_KEY);
  } catch {
    /* storage blocked: nothing to remember it in */
  }
}

/**
 * Where this page view came from: the campaign tags in the address, and the
 * referrer when it is another site (our own pages are not a source).
 */
export function arrivalOf(href: string, referrer: string): Pick<SiteEvent, 'referrer' | 'utmSource' | 'utmMedium' | 'utmCampaign' | 'eid'> {
  const out: Pick<SiteEvent, 'referrer' | 'utmSource' | 'utmMedium' | 'utmCampaign' | 'eid'> = {};
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return out;
  }
  const q = url.searchParams;
  const set = (k: 'utmSource' | 'utmMedium' | 'utmCampaign' | 'eid', name: string) => {
    const v = q.get(name);
    if (v) out[k] = v.slice(0, 500);
  };
  set('utmSource', 'utm_source');
  set('utmMedium', 'utm_medium');
  set('utmCampaign', 'utm_campaign');
  set('eid', 'eid');
  if (referrer) {
    try {
      if (new URL(referrer).host !== url.host) out.referrer = referrer.slice(0, 2048);
    } catch {
      /* not a URL */
    }
  }
  return out;
}

/** Page views first, then the rest in the order they happened. */
export function orderBatch(events: SiteEvent[]): SiteEvent[] {
  return [...events.filter((e) => e.kind === 'page_view'), ...events.filter((e) => e.kind !== 'page_view')];
}

let queue: SiteEvent[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

function flush(): void {
  timer = null;
  const batch = orderBatch(queue).slice(0, 20);
  queue = [];
  if (batch.length === 0) return;
  const body = JSON.stringify({ events: batch });
  try {
    if (navigator.sendBeacon?.(COLLECT_URL, new Blob([body], { type: 'application/json' }))) return;
  } catch {
    /* fall through to fetch */
  }
  void fetch(COLLECT_URL, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'application/json' } }).catch(() => undefined);
}

/** Queue one event; never throws, never blocks the page. */
export function trackSiteEvent(event: SiteEvent): void {
  if (isOptedOut()) return;
  queue.push(event);
  if (!timer) timer = setTimeout(flush, FLUSH_MS);
}
