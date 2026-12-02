/**
 * /api/collect forwards Store Analytics events to the API with the visitor's
 * address and browser, and always answers 204. The API call is mocked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const postSiteEvents = vi.fn(async () => undefined);
vi.mock('@/lib/smmta', () => ({ postSiteEvents }));

const { POST } = await import('./route');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const req = (body: unknown, headers: Record<string, string> = { 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'user-agent': UA }) =>
  new NextRequest('http://localhost/api/collect', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers });

afterEach(() => {
  postSiteEvents.mockClear();
  delete process.env.STORE_SITE_STATS_DISABLED;
});

describe('POST /api/collect', () => {
  it('forwards the events with the first forwarded address and the browser', async () => {
    const res = await POST(req({ events: [{ kind: 'page_view', path: '/', referrer: 'https://www.google.com/' }] }));
    expect(res.status).toBe(204);
    expect(postSiteEvents).toHaveBeenCalledWith({ ip: '203.0.113.9', userAgent: UA, events: [{ kind: 'page_view', path: '/', referrer: 'https://www.google.com/' }] });
  });

  it('drops a bad body, no address, or a body too big — still 204', async () => {
    expect((await POST(req('not json'))).status).toBe(204);
    expect((await POST(req({ events: [{ kind: 'hack', path: '/' }] }))).status).toBe(204);
    expect((await POST(req({ events: [{ kind: 'page_view', path: '/' }] }, { 'user-agent': UA }))).status).toBe(204);
    expect((await POST(req('x'.repeat(40_000)))).status).toBe(204);
    expect(postSiteEvents).not.toHaveBeenCalled();
  });

  it('an API failure never reaches the page', async () => {
    postSiteEvents.mockRejectedValueOnce(new Error('down'));
    expect((await POST(req({ events: [{ kind: 'page_view', path: '/' }] }))).status).toBe(204);
  });
});
