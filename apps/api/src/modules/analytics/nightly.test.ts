/**
 * Store Analytics nightly upkeep: daily totals (shop and product rows,
 * re-runnable), missing days caught up, 13-month pruning. Dates are in early
 * 2027 / 2025 so nothing here touches another test file's rows.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { channels, customerOrders, customers, orderLines, products, webDailyStats, webEvents } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { ALL_PRODUCTS, pruneEvents, rollUpDay, runNightly } from './nightly.service.js';

const RUN = randomUUID().slice(0, 8);
const COMPANY = getSingletonCompanyId();
let ch: string;
let p1: string;
let orderId: string;
let customerId: string;

const ev = (visitor: string, when: string, kind: string, more: Partial<typeof webEvents.$inferInsert> = {}) => ({
  companyId: COMPANY, channelId: ch, visitor, occurredAt: new Date(when), kind, path: '/', device: 'desktop', source: 'direct', ...more,
});
const stats = (day: string) => getDb().select().from(webDailyStats).where(and(eq(webDailyStats.day, day), eq(webDailyStats.channelId, ch)));

beforeAll(async () => {
  const db = getDb();
  const [c] = await db.insert(channels).values({ slug: `night-${RUN}`, kind: 'STOREFRONT', displayName: 'Nightly test' }).returning();
  ch = c!.id;
  const [p] = await db.insert(products).values({ companyId: COMPANY, name: `Night ${RUN}` }).returning();
  p1 = p!.id;
  const [cust] = await db.insert(customers).values({ companyId: COMPANY, name: `Night ${RUN}` }).returning();
  customerId = cust!.id;
  const [o] = await db.insert(customerOrders).values({ companyId: COMPANY, orderNumber: `NIGHT-${RUN}`, customerId, orderDate: '2027-01-07', orderTotal: '20.00', status: 'CONFIRMED' }).returning();
  orderId = o!.id;
  await db.insert(orderLines).values({ orderId, productId: p1, quantity: 2, pricePerUnit: '10.00', lineTotal: '20.00' });
  await db.insert(webEvents).values([
    // 7 Jan 2027 (UK = UTC in winter): two visitors, one buys.
    ev('a', '2027-01-07T09:00:00Z', 'page_view'),
    ev('a', '2027-01-07T09:01:00Z', 'product_view', { productId: p1 }),
    ev('a', '2027-01-07T09:02:00Z', 'product_view', { productId: p1 }),
    ev('a', '2027-01-07T09:03:00Z', 'add_to_cart', { productId: p1 }),
    ev('a', '2027-01-07T09:10:00Z', 'purchase', { orderId }),
    ev('b', '2027-01-07T23:59:00Z', 'page_view'),
    // 5 Jan: a day the worker "missed".
    ev('c', '2027-01-05T12:00:00Z', 'page_view'),
    // Old enough to prune (and an event just inside 13 months).
    ev('old', '2025-06-01T12:00:00Z', 'page_view'),
    ev('kept', '2025-12-15T12:00:00Z', 'page_view'),
  ]);
});

afterAll(async () => {
  const db = getDb();
  await db.delete(webEvents).where(eq(webEvents.channelId, ch));
  await db.delete(webDailyStats).where(eq(webDailyStats.channelId, ch));
  await db.delete(orderLines).where(eq(orderLines.orderId, orderId));
  await db.delete(customerOrders).where(eq(customerOrders.id, orderId));
  await db.delete(customers).where(eq(customers.id, customerId));
  await db.delete(products).where(eq(products.id, p1));
  await db.delete(channels).where(eq(channels.id, ch));
});

describe('daily totals', () => {
  it('a shop row and a product row for the day, and a re-run replaces them', async () => {
    await rollUpDay('2027-01-07');
    await rollUpDay('2027-01-07');
    const rows = await stats('2027-01-07');
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.productId === ALL_PRODUCTS)).toMatchObject({ visitors: 2, pageViews: 2, productViews: 2, addToCarts: 1, purchases: 1 });
    expect(rows.find((r) => r.productId === p1)).toMatchObject({ visitors: 1, pageViews: 0, productViews: 2, addToCarts: 1, purchases: 1 });
  });
});

describe('the nightly run', () => {
  it('does yesterday and catches up a missed day with events', async () => {
    await getDb().delete(webDailyStats).where(eq(webDailyStats.channelId, ch));
    const r = await runNightly(new Date('2027-01-08T01:30:00Z'));
    expect(r.days).toContain('2027-01-07');
    expect(r.days).toContain('2027-01-05');
    expect(r.days).not.toContain('2027-01-06'); // no events that day
    expect((await stats('2027-01-05')).find((x) => x.productId === ALL_PRODUCTS)).toMatchObject({ visitors: 1, pageViews: 1 });
    expect(r.pruned).toBeGreaterThanOrEqual(1);
  });

  it('has deleted events older than 13 months, kept newer ones, and pruning again does nothing', async () => {
    expect(await pruneEvents(new Date('2027-01-08T01:30:00Z'))).toBe(0);
    const left = (await getDb().select({ visitor: webEvents.visitor }).from(webEvents).where(and(eq(webEvents.channelId, ch), inArray(webEvents.visitor, ['old', 'kept'])))).map((r) => r.visitor);
    expect(left).toEqual(['kept']);
  });
});
