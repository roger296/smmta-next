/**
 * Per-API rate-limit pauses. When eBay answers 429 (or RATE_LIMITED inside a
 * GraphQL 200) the transport records the reset time here, and every later call
 * to that API fails fast with EbayRateLimitError until it passes, so no job
 * keeps hammering a closed window. In memory per process: the worker makes
 * nearly every call, and a process restart simply asks eBay again.
 */
import type { EbayApi } from './ebay.types.js';

/** When eBay gives no reset time, wait this long. */
export const DEFAULT_RATE_LIMIT_PAUSE_MS = 60_000;

const pausedUntil = new Map<EbayApi, number>();

export function pauseApi(api: EbayApi, until: Date): void {
  const current = pausedUntil.get(api) ?? 0;
  if (until.getTime() > current) pausedUntil.set(api, until.getTime());
}

/** The moment the API's pause ends, or null when it is not paused. */
export function apiPausedUntil(api: EbayApi, now: number = Date.now()): Date | null {
  const until = pausedUntil.get(api);
  if (until === undefined) return null;
  if (until <= now) {
    pausedUntil.delete(api);
    return null;
  }
  return new Date(until);
}

/** Every API currently paused, for the Connection screen. */
export function pausedApis(now: number = Date.now()): Array<{ api: EbayApi; until: string }> {
  const out: Array<{ api: EbayApi; until: string }> = [];
  for (const api of [...pausedUntil.keys()]) {
    const until = apiPausedUntil(api, now);
    if (until) out.push({ api, until: until.toISOString() });
  }
  return out;
}

/**
 * Reads the reset time from a 429's headers: Retry-After (seconds or a date),
 * else eBay's rate-limit reset header, else the default pause. // UNVERIFIED:
 * which header eBay sends on a 429 is not stated in the OpenAPI documents.
 */
export function resetTimeFrom(headers: Headers, now: number = Date.now()): Date {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return new Date(now + secs * 1000);
    const at = Date.parse(retryAfter);
    if (!Number.isNaN(at)) return new Date(at);
  }
  const reset = headers.get('x-ratelimit-reset') ?? headers.get('x-ebay-c-ratelimit-reset');
  if (reset) {
    const n = Number(reset);
    if (Number.isFinite(n)) return new Date(n > 1e12 ? n : n > 1e9 ? n * 1000 : now + n * 1000);
    const at = Date.parse(reset);
    if (!Number.isNaN(at)) return new Date(at);
  }
  return new Date(now + DEFAULT_RATE_LIMIT_PAUSE_MS);
}

/** For tests. */
export function resetRateLimitsForTests(): void {
  pausedUntil.clear();
}
