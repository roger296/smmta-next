/**
 * Store Analytics reports against a known scenario (two UK days in 2031):
 *
 *  v1 (day 1): from an email of campaign C → home of P1, views P1 twice, adds
 *     it, orders O1 (2 × P1 £40 + 1 × P2 £10 = £50 ex VAT).
 *  v2 (day 1): from Google → views P2; its order O2 was cancelled.
 *  v3 (day 1): direct → two pages.
 *  v1 (day 2): direct → home (a new daily visitor: no cookie).
 *  O3: a £30 shop order with no tracked visit.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { channels, customerOrders, customers, emailCampaigns, emailSends, orderLines, products, webEvents } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { CampaignsService } from '../email/services/campaigns.service.js';
import { makeContact } from '../email/testing.js';
import { featuredProductIds, AnalyticsReportsService } from './reports.service.js';
import { parseRange } from './analytics-admin.routes.js';

const RUN = randomUUID().slice(0, 8);
const COMPANY = getSingletonCompanyId();
const reports = new AnalyticsReportsService();
let app: FastifyInstance;
let token: string;
let ch: string;
let campaignId: string;
const P: Record<string, string> = {};
const O: Record<string, string> = {};
let customerId: string;
const sends: string[] = [];

const at = (day: 1 | 2, minute: number) => new Date(`2031-03-1${day === 1 ? 0 : 1}T10:${String(minute).padStart(2, '0')}:00Z`);
const range = () => ({ from: '2031-03-10', to: '2031-03-11', channelId: ch });

beforeAll(async () => {
  const db = getDb();
  const [c] = await db.insert(channels).values({ slug: `rep-${RUN}`, kind: 'STOREFRONT', displayName: 'Report test' }).returning();
  ch = c!.id;
  for (const name of ['P1', 'P2', 'P3']) {
    const [p] = await db.insert(products).values({ companyId: COMPANY, name: `${name} ${RUN}`, slug: `${name.toLowerCase()}-${RUN}` }).returning();
    P[name] = p!.id;
  }
  const [cust] = await db.insert(customers).values({ companyId: COMPANY, name: `Report ${RUN}`, email: `rep-${RUN}@example.com` }).returning();
  customerId = cust!.id;
  const order = async (key: string, total: string, status: 'CONFIRMED' | 'CANCELLED' = 'CONFIRMED') => {
    const [o] = await db.insert(customerOrders).values({ companyId: COMPANY, orderNumber: `REP-${RUN}-${key}`, customerId, orderDate: '2031-03-10', orderTotal: total, grandTotal: total, status, salesChannelId: ch }).returning();
    O[key] = o!.id;
  };
  await order('O1', '50.00');
  await order('O2', '99.00', 'CANCELLED');
  await order('O3', '30.00');
  await db.insert(orderLines).values([
    { orderId: O.O1!, productId: P.P1!, quantity: 2, pricePerUnit: '20.00', lineTotal: '40.00' },
    { orderId: O.O1!, productId: P.P2!, quantity: 1, pricePerUnit: '10.00', lineTotal: '10.00' },
    { orderId: O.O2!, productId: P.P2!, quantity: 1, pricePerUnit: '99.00', lineTotal: '99.00' },
  ]);

  const camp = await new CampaignsService().create(
    { name: `Report campaign ${RUN}`, kind: 'manual', subject: 'S', segment: {}, content: [{ type: 'ProductGrid', props: { products: [{ productId: P.P1, name: 'P1', priceGbp: '20' }, { productId: P.P3, name: 'P3', priceGbp: '5' }] } }] } as never,
    'user-1',
  );
  campaignId = camp.id;
  const send = async (over: Partial<typeof emailSends.$inferInsert>) => {
    const contact = await makeContact();
    const [s] = await db.insert(emailSends).values({ companyId: COMPANY, campaignId, contactId: contact.id, class: 'marketing', kind: 'manual', templateKey: 'manual', idempotencyKey: `rep:${randomUUID()}`, status: 'sent', sentAt: at(1, 0), ...over }).returning();
    sends.push(s!.id);
    return s!.id;
  };
  const clicked = await send({ deliveredAt: at(1, 1), firstClickAt: at(1, 2) });
  await send({ deliveredAt: at(1, 1) });
  await send({});
  await send({ kind: 'test', sentAt: new Date('2031-03-01T10:00:00Z'), deliveredAt: at(1, 1), firstClickAt: at(1, 2) });

  const ev = (visitor: string, when: Date, kind: string, path: string, more: Partial<typeof webEvents.$inferInsert> = {}) => ({
    companyId: COMPANY, channelId: ch, visitor, occurredAt: when, kind, path, device: 'desktop', source: 'direct', ...more,
  });
  const email = { source: 'email', emailCampaignId: campaignId, emailSendId: clicked, utmSource: 'email' };
  await db.insert(webEvents).values([
    ev('v1', at(1, 10), 'page_view', '/shop/p1', email),
    ev('v1', at(1, 11), 'product_view', '/shop/p1', { ...email, productId: P.P1 }),
    ev('v1', at(1, 12), 'product_view', '/shop/p1', { ...email, productId: P.P1 }),
    ev('v1', at(1, 13), 'add_to_cart', '/shop/p1', { ...email, productId: P.P1 }),
    ev('v1', at(1, 20), 'purchase', '/confirmation/x', { ...email, orderId: O.O1 }),
    ev('v2', at(1, 10), 'page_view', '/shop/p2', { source: 'search', referrerHost: 'google.co.uk' }),
    ev('v2', at(1, 11), 'product_view', '/shop/p2', { source: 'search', referrerHost: 'google.co.uk', productId: P.P2 }),
    ev('v2', at(1, 15), 'purchase', '/confirmation/y', { source: 'search', referrerHost: 'google.co.uk', orderId: O.O2 }),
    ev('v3', at(1, 10), 'page_view', '/'),
    ev('v3', at(1, 11), 'page_view', '/shop'),
    ev('v1', at(2, 10), 'page_view', '/', { device: 'mobile' }),
  ] as never);

  app = await buildApp();
  await app.ready();
  token = app.jwt.sign({ userId: 'admin-test', companyId: 'x', email: 'admin@example.com', roles: ['admin'] });
});

afterAll(async () => {
  const db = getDb();
  await db.delete(webEvents).where(eq(webEvents.channelId, ch));
  await db.delete(emailSends).where(inArray(emailSends.id, sends));
  await db.delete(emailCampaigns).where(eq(emailCampaigns.id, campaignId));
  await db.delete(orderLines).where(inArray(orderLines.orderId, Object.values(O)));
  await db.delete(customerOrders).where(inArray(customerOrders.id, Object.values(O)));
  await db.delete(customers).where(eq(customers.id, customerId));
  await db.delete(products).where(inArray(products.id, Object.values(P)));
  await db.delete(channels).where(eq(channels.id, ch));
  await app.close();
});

describe('overview', () => {
  it('counts daily visitors, pages, products, baskets, and every non-cancelled shop order', async () => {
    const o = await reports.overview(range());
    expect(o).toMatchObject({ visitors: 4, pageViews: 5, productViews: 3, addToCarts: 1, orders: 2, salesExVat: 80, conversionRate: 0.5 });
    expect(o.daily).toEqual([
      { day: '2031-03-10', visitors: 3, pageViews: 4, addToCarts: 1, orders: 2 },
      { day: '2031-03-11', visitors: 1, pageViews: 1, addToCarts: 0, orders: 0 },
    ]);
    expect(o.devices).toEqual([{ device: 'desktop', visitors: 3 }, { device: 'mobile', visitors: 1 }]);
  });

  it('an order a tracked visit led to counts even when it isn’t tagged with the shop', async () => {
    await getDb().update(customerOrders).set({ salesChannelId: null }).where(eq(customerOrders.id, O.O1!));
    expect(await reports.overview(range())).toMatchObject({ orders: 2, salesExVat: 80 });
    await getDb().update(customerOrders).set({ salesChannelId: ch }).where(eq(customerOrders.id, O.O1!));
  });

  it('one day, and another shop sees nothing', async () => {
    expect((await reports.overview({ ...range(), to: '2031-03-10' })).visitors).toBe(3);
    expect((await reports.overview({ ...range(), channelId: randomUUID() })).visitors).toBe(0);
  });
});

describe('pages, products, sources', () => {
  it('ranks pages by views', async () => {
    const pages = await reports.pages(range());
    expect(pages[0]).toEqual({ path: '/', views: 2, visitors: 2 });
    expect(pages).toHaveLength(4);
  });

  it('products: views, viewers, baskets, and sales from tracked orders only (not the cancelled one)', async () => {
    const list = await reports.products(range());
    const p1 = list.find((p) => p.productId === P.P1)!;
    const p2 = list.find((p) => p.productId === P.P2)!;
    expect(p1).toMatchObject({ views: 2, viewers: 1, addToCarts: 1, orders: 1, units: 2, salesExVat: 40 });
    expect(p2).toMatchObject({ views: 1, viewers: 1, addToCarts: 0, orders: 1, units: 1, salesExVat: 10 });
    expect(list.some((p) => p.productId === P.P3)).toBe(false);
  });

  it('sources and campaigns', async () => {
    const s = await reports.sources(range());
    const by = Object.fromEntries(s.bySource.map((x) => [x.source, x]));
    expect(by.email).toMatchObject({ visitors: 1, addToCarts: 1, orders: 1, salesExVat: 50 });
    expect(by.search).toMatchObject({ visitors: 1, orders: 0 });
    expect(by.direct).toMatchObject({ visitors: 2, orders: 0 });
    expect(s.referrers).toEqual([{ host: 'google.co.uk', visitors: 1 }]);
    expect(s.campaigns).toEqual([{ campaignId, name: `Report campaign ${RUN}`, visitors: 1, productViews: 2, addToCarts: 1, orders: 1, salesExVat: 50 }]);
  });
});

describe('a campaign end to end', () => {
  it('sent → delivered → clicked → visited → viewed → basket → ordered, by product, featured first', async () => {
    const c = (await reports.campaign(campaignId, new Date('2031-03-12T12:00:00Z')))!;
    expect(c.range).toMatchObject({ from: '2031-03-10', to: '2031-03-12' });
    expect(c.funnel).toEqual({ sent: 3, delivered: 2, clicked: 1, visitors: 1, productViewers: 1, productViews: 2, basketVisitors: 1, addToCarts: 1, orders: 1, salesExVat: 50 });
    expect(c.products.map((p) => [p.productId, p.featured, p.views, p.orders])).toEqual([
      [P.P1, true, 2, 1],
      [P.P3, true, 0, 0],
      [P.P2, false, 0, 1],
    ]);
    expect(await reports.campaign(randomUUID())).toBeNull();
  });

  it('finds featured products anywhere in the blocks', () => {
    expect(featuredProductIds([{ type: 'Hero', props: {} }, { type: 'ProductGrid', props: { products: [{ productId: 'DBE71DF6-D107-4415-B8E5-CC0DFA762465' }, { productId: 'nope' }] } }])).toEqual(['dbe71df6-d107-4415-b8e5-cc0dfa762465']);
  });
});

describe('routes', () => {
  const get = (url: string, auth = true) => app.inject({ method: 'GET', url: `/api/v1${url}`, headers: auth ? { authorization: `Bearer ${token}` } : {} });

  it('need a signed-in admin, and check the range', async () => {
    expect((await get('/analytics/overview', false)).statusCode).toBe(401);
    expect((await get('/analytics/overview?from=2031-03-11&to=2031-03-10')).statusCode).toBe(400);
    expect((await get('/analytics/overview?from=31-03-2031')).statusCode).toBe(400);
    expect((await get(`/analytics/campaigns/${randomUUID()}`)).statusCode).toBe(404);
  });

  it('serve the reports', async () => {
    const o = await get(`/analytics/overview?from=2031-03-10&to=2031-03-11&channel=${ch}`);
    expect(o.statusCode).toBe(200);
    expect(o.json().data.visitors).toBe(4);
    expect((await get(`/analytics/sources?from=2031-03-10&to=2031-03-11&channel=${ch}`)).json().data.bySource.length).toBe(3);
    expect((await get(`/analytics/products?from=2031-03-10&to=2031-03-11&channel=${ch}&limit=1`)).json().data).toHaveLength(1);
    expect((await get(`/analytics/pages?from=2031-03-10&to=2031-03-11&channel=${ch}`)).json().data[0].path).toBe('/');
    const sum = (await get(`/analytics/summary?from=2031-03-10&to=2031-03-11&channel=${ch}`)).json().data;
    expect(sum).toMatchObject({ visitors: 4, sources: { campaigns: [{ campaignId }] } });
    expect((await get('/analytics/shops')).json().data.some((s: { id: string }) => s.id === ch)).toBe(true);
    expect((await get(`/analytics/campaigns/${campaignId}`)).statusCode).toBe(200);
  });

  it('defaults to the last 30 days', () => {
    expect(parseRange({}, new Date('2031-03-31T12:00:00Z'))).toMatchObject({ from: '2031-03-02', to: '2031-03-31', channelId: null });
    expect(parseRange({ days: '7' }, new Date('2031-03-31T12:00:00Z'))).toMatchObject({ from: '2031-03-25' });
  });
});
