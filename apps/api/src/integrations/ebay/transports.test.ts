import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RestTransport } from './rest-transport.js';
import { GraphqlTransport } from './graphql-transport.js';
import {
  EbayAmbiguousError,
  EbayGraphqlError,
  EbayHttpError,
  EbayRateLimitError,
  EbayUnauthorisedError,
} from './errors.js';
import { apiPausedUntil, resetRateLimitsForTests } from './rate-limits.js';
import type { EbayTokenProvider } from './ebay.types.js';

const ctx = { accountId: 'acc-1', marketplaceId: 'MKT', contentLanguage: 'xx-XX' };

function tokens(): EbayTokenProvider & { forced: number } {
  let n = 0;
  return {
    forced: 0,
    async getAccessToken() {
      return `t${n}`;
    },
    async forceRefresh() {
      this.forced++;
      n++;
      return `t${n}`;
    },
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A fetch that answers from a queue, recording each request. */
function scripted(...replies: Array<Response | 'hang' | Error>) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (url: URL | string, init: RequestInit = {}) => {
    seen.push({ url: String(url), init });
    const r = replies.shift();
    if (!r) throw new Error('no scripted reply');
    if (r === 'hang') {
      return new Promise<Response>((_res, rej) => {
        init.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }
    if (r instanceof Error) throw r;
    return r;
  });
  return { fn: fn as unknown as typeof fetch, seen, calls: () => fn.mock.calls.length };
}

const noSleep = async () => {};

beforeEach(() => resetRateLimitsForTests());
afterEach(() => {
  vi.useRealTimers();
  resetRateLimitsForTests();
});

describe('RestTransport', () => {
  it('sends the marketplace and language headers from the call context', async () => {
    const f = scripted(json(200, { ok: true }));
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    await t.request({ api: 'inventory', method: 'GET', path: '/inventory_item/A', ctx });
    const h = f.seen[0]!.init.headers as Record<string, string>;
    expect(f.seen[0]!.url).toBe('https://api.sandbox.ebay.com/sell/inventory/v1/inventory_item/A');
    expect(h['X-EBAY-C-MARKETPLACE-ID']).toBe('MKT');
    expect(h['Content-Language']).toBe('xx-XX');
    expect(h.Authorization).toBe('Bearer t0');
  });

  it('on 401 refreshes once and retries once', async () => {
    const tk = tokens();
    const f = scripted(json(401, {}), json(200, { ok: 1 }));
    const t = new RestTransport({ env: 'sandbox', tokens: tk, fetchImpl: f.fn, sleep: noSleep });
    const res = await t.request<{ ok: number }>({ api: 'inventory', method: 'GET', path: '/x', ctx });
    expect(res.body).toEqual({ ok: 1 });
    expect(tk.forced).toBe(1);
    expect(f.calls()).toBe(2);
    expect((f.seen[1]!.init.headers as Record<string, string>).Authorization).toBe('Bearer t1');
  });

  it('a second 401 after the refresh is not retried again', async () => {
    const tk = tokens();
    const f = scripted(json(401, {}), json(401, {}), json(200, {}));
    const t = new RestTransport({ env: 'sandbox', tokens: tk, fetchImpl: f.fn, sleep: noSleep });
    await expect(t.request({ api: 'inventory', method: 'GET', path: '/x', ctx })).rejects.toBeInstanceOf(EbayUnauthorisedError);
    expect(f.calls()).toBe(2);
    expect(tk.forced).toBe(1);
  });

  it('429 raises the rate-limit error and pauses that API until the reset time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-01-01T10:00:00Z'));
    const f = scripted(json(429, {}, { 'retry-after': '120' }), json(200, {}));
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    const err = await t.request({ api: 'inventory', method: 'GET', path: '/x', ctx }).catch((e) => e);
    expect(err).toBeInstanceOf(EbayRateLimitError);
    expect((err as EbayRateLimitError).resetAt.toISOString()).toBe('2030-01-01T10:02:00.000Z');
    // Paused: the next call fails fast without reaching eBay.
    await expect(t.request({ api: 'inventory', method: 'GET', path: '/x', ctx })).rejects.toBeInstanceOf(EbayRateLimitError);
    expect(f.calls()).toBe(1);
    // Another API is not affected.
    expect(apiPausedUntil('fulfillment')).toBeNull();
    // After the reset the API is called again.
    vi.setSystemTime(new Date('2030-01-01T10:02:01Z'));
    await t.request({ api: 'inventory', method: 'GET', path: '/x', ctx });
    expect(f.calls()).toBe(2);
  });

  it('retries a 5xx on a repeatable call a bounded number of times', async () => {
    const f = scripted(json(500, {}), json(502, {}), json(503, {}), json(500, {}), json(200, {}));
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep, maxRetries: 3 });
    const err = await t.request({ api: 'inventory', method: 'GET', path: '/x', ctx }).catch((e) => e);
    expect(err).toBeInstanceOf(EbayHttpError);
    expect((err as EbayHttpError).status).toBe(500);
    expect(f.calls()).toBe(4);
  });

  it('recovers when a 5xx clears within the bound', async () => {
    const f = scripted(json(503, {}), json(200, { ok: true }));
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    const res = await t.request({ api: 'inventory', method: 'PUT', path: '/x', ctx, body: {} });
    expect(res.status).toBe(200);
  });

  it('a 5xx on a POST is ambiguous and is not retried', async () => {
    const f = scripted(json(500, {}), json(200, {}));
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    const err = await t.request({ api: 'inventory', method: 'POST', path: '/offer', ctx, body: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(EbayAmbiguousError);
    expect(f.calls()).toBe(1);
  });

  it('a timeout returns ambiguous, distinct from a failure', async () => {
    vi.useFakeTimers();
    const f = scripted('hang');
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep, timeoutMs: 1000 });
    const p = t.request({ api: 'inventory', method: 'POST', path: '/offer', ctx, body: {} }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1001);
    const err = await p;
    expect(err).toBeInstanceOf(EbayAmbiguousError);
    expect((err as EbayAmbiguousError).reason).toBe('timeout');
  });

  it('a refused connection is a plain failure, not ambiguous', async () => {
    const f = scripted(Object.assign(new Error('connect'), { cause: { code: 'ECONNREFUSED' } }));
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    const err = await t.request({ api: 'inventory', method: 'POST', path: '/offer', ctx, body: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(EbayHttpError);
    expect((err as EbayHttpError).status).toBe(0);
  });

  it('a 4xx carries eBay’s error ids', async () => {
    const f = scripted(json(400, { errors: [{ errorId: 25129, message: 'Invalid size' }] }));
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    const err = (await t.request({ api: 'inventory', method: 'PUT', path: '/x', ctx, body: {} }).catch((e) => e)) as EbayHttpError;
    expect(err.status).toBe(400);
    expect(err.errorIds).toEqual([25129]);
  });

  it('a malformed reply to a change is ambiguous', async () => {
    const f = scripted(new Response('<html>oops', { status: 200 }));
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    await expect(t.request({ api: 'inventory', method: 'POST', path: '/offer', ctx, body: {} })).rejects.toBeInstanceOf(EbayAmbiguousError);
  });
});

describe('GraphqlTransport', () => {
  const q = { api: 'cancellation' as const, query: 'mutation { x }', ctx };

  it('treats RATE_LIMITED inside an HTTP 200 as a rate limit and pauses the API', async () => {
    const f = scripted(json(200, { errors: [{ message: 'slow down', extensions: { code: 'RATE_LIMITED' } }] }), json(200, { data: {} }));
    const t = new GraphqlTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    await expect(t.request(q)).rejects.toBeInstanceOf(EbayRateLimitError);
    expect(apiPausedUntil('cancellation')).not.toBeNull();
    await expect(t.request(q)).rejects.toBeInstanceOf(EbayRateLimitError);
    expect(f.calls()).toBe(1);
  });

  it('other GraphQL errors are refusals', async () => {
    const f = scripted(json(200, { errors: [{ message: 'Unknown field', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }] }));
    const t = new GraphqlTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    const err = (await t.request(q).catch((e) => e)) as EbayGraphqlError;
    expect(err).toBeInstanceOf(EbayGraphqlError);
    expect(err.codes).toEqual(['GRAPHQL_VALIDATION_FAILED']);
  });

  it('401 refreshes once and retries once', async () => {
    const tk = tokens();
    const f = scripted(json(401, {}), json(200, { data: { ok: true } }));
    const t = new GraphqlTransport({ env: 'sandbox', tokens: tk, fetchImpl: f.fn, sleep: noSleep });
    await expect(t.request<{ ok: boolean }>(q)).resolves.toEqual({ ok: true });
    expect(tk.forced).toBe(1);
  });

  it('a mutation timing out is ambiguous; a query is retried within the bound', async () => {
    vi.useFakeTimers();
    const f = scripted('hang');
    const t = new GraphqlTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep, timeoutMs: 500 });
    const p = t.request(q).catch((e) => e);
    await vi.advanceTimersByTimeAsync(501);
    expect(await p).toBeInstanceOf(EbayAmbiguousError);

    const g = scripted(json(503, {}), json(200, { data: { list: [] } }));
    const t2 = new GraphqlTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: g.fn, sleep: noSleep });
    await expect(t2.request({ ...q, repeatable: true })).resolves.toEqual({ list: [] });
    expect(g.calls()).toBe(2);
  });

  it('5xx on a mutation is ambiguous and not retried', async () => {
    const f = scripted(json(500, {}), json(200, { data: {} }));
    const t = new GraphqlTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: f.fn, sleep: noSleep });
    await expect(t.request(q)).rejects.toBeInstanceOf(EbayAmbiguousError);
    expect(f.calls()).toBe(1);
  });
});

describe('bug bash: a reply lost mid-body', () => {
  it('a change whose 2xx body cannot be read is an unknown outcome; a read is retried', async () => {
    const broken = () => {
      const res = new Response('{"listingId":', { status: 200 });
      Object.defineProperty(res, 'text', { value: () => Promise.reject(new TypeError('terminated')) });
      return res;
    };
    const post = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: scripted(broken()).fn, sleep: noSleep });
    await expect(post.request({ api: 'inventory', method: 'POST', path: '/offer/1/publish', ctx })).rejects.toBeInstanceOf(EbayAmbiguousError);
    const get = scripted(broken(), json(200, { ok: true }));
    const t = new RestTransport({ env: 'sandbox', tokens: tokens(), fetchImpl: get.fn, sleep: noSleep });
    await expect(t.request({ api: 'inventory', method: 'GET', path: '/offer/1', ctx })).resolves.toMatchObject({ body: { ok: true } });
  });
});
