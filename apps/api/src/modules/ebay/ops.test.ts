/**
 * Section 10 against the test database and the fake eBay: alerts triggered
 * and emailed once per cause, the order-poll watch, listings ended by eBay,
 * the digest block, the Activity and alert routes, the Listings additions and
 * bulk actions, and the connector tools' shape.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { and, eq, inArray, like } from 'drizzle-orm';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { ebayAlerts, ebayListingItems, ebayListings, ebaySyncLog, productListingSettings } from '../../db/schema/index.js';
import { FakeSendGrid, resetSendGridForTests, setSendGridForTests } from '../../integrations/sendgrid/sendgrid.js';
import { ADMIN_TOOLS } from '../mcp/tools.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { raiseAlert, resolveAlert } from './alerts.js';
import { alertRecipient, renderAlertEmail, runOrderPollWatch, sendPendingAlerts } from './alert-mail.js';
import { ebayDigestBlock, ebayDigestLines } from './digest-block.js';
import { DigestService } from '../digest/digest.service.js';
import { evaluateChannel } from './evaluate.service.js';
import { loadEbayChannel, patchChannelConfig } from './ebay-channels.js';
import { publishListing } from './publish.service.js';
import { driftCheck } from './stock-sync.service.js';
import { makeListingRig, withEnv, type ListingRig } from './testing.js';

let r: ListingRig;
let restore: () => void;
let app: FastifyInstance;
let token: string;
let sg: FakeSendGrid;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  token = app.jwt.sign({ userId: 'op', companyId: 'x', email: 'op@example.com', roles: ['admin'] });
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  r = await makeListingRig();
  restore = withEnv({ EBAY_LISTING_MODE: 'live', EBAY_STOCK_PUSH_ENABLED: 'true', EBAY_ORDER_IMPORT_ENABLED: 'true', EBAY_ALERT_EMAIL: 'ebay-alerts@example.com' });
  sg = new FakeSendGrid();
  setSendGridForTests(sg);
});

afterEach(async () => {
  vi.useRealTimers();
  restore();
  resetSendGridForTests();
  const db = getDb();
  await db.delete(ebayAlerts).where(like(ebayAlerts.causeKey, `%${r.run}%`));
  await db.delete(ebayAlerts).where(eq(ebayAlerts.channelId, r.channelId));
  const listings = await db.select({ id: ebayListings.id }).from(ebayListings).where(eq(ebayListings.channelId, r.channelId));
  if (listings.length) await db.delete(ebaySyncLog).where(inArray(ebaySyncLog.entityId, listings.map((l) => l.id)));
  await db.delete(productListingSettings).where(eq(productListingSettings.channelId, r.channelId));
  await db.delete(ebayListingItems).where(eq(ebayListingItems.channelId, r.channelId));
  await db.delete(ebayListings).where(eq(ebayListings.channelId, r.channelId));
  await r.cleanupListing();
});

const auth = () => ({ authorization: `Bearer ${token}` });
const mine = (s: FakeSendGrid) => s.sent.filter((m) => m.html.includes(r.run) || m.subject.includes(r.run));

async function listed(stock: number) {
  const p = await r.product({ stock });
  await r.include('product', p);
  await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
  const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
  expect(await publishListing(l!.id)).toBe('published');
  const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
  return { productId: p, listingId: l!.id, sku: item!.sku, offerId: item!.offerId! };
}

describe('alerts are emailed once per cause', () => {
  it('sends a new alert once; raising it again only counts; once resolved, a new occurrence is sent', async () => {
    const cause = `test_alert:${r.run}`;
    await raiseAlert({ kind: 'ebay_dispatch_late', causeKey: cause, severity: 'urgent', message: `Order ${r.run} must ship today.` });
    await sendPendingAlerts();
    await raiseAlert({ kind: 'ebay_dispatch_late', causeKey: cause, severity: 'urgent', message: `Order ${r.run} must ship today.` });
    await raiseAlert({ kind: 'ebay_dispatch_late', causeKey: cause, severity: 'urgent', message: `Order ${r.run} must ship today.` });
    await sendPendingAlerts();
    expect(mine(sg)).toHaveLength(1);
    expect(mine(sg)[0]).toMatchObject({ to: 'ebay-alerts@example.com', category: 'transactional', subject: '[Urgent] An eBay order is close to its dispatch-by time' });
    const [row] = await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, cause));
    expect(row).toMatchObject({ count: 3 });
    expect(row!.sentAt).not.toBeNull();

    await resolveAlert(cause);
    await raiseAlert({ kind: 'ebay_dispatch_late', causeKey: cause, message: `Order ${r.run} again.` });
    await sendPendingAlerts();
    expect(mine(sg)).toHaveLength(2);
  });

  it('falls back to SUPPLIER_ORDER_ALERT_EMAIL, and sends nothing with no address at all', async () => {
    const a = withEnv({ EBAY_ALERT_EMAIL: '', SUPPLIER_ORDER_ALERT_EMAIL: 'ops@example.com' });
    try {
      expect(alertRecipient()).toBe('ops@example.com');
    } finally {
      a();
    }
    const b = withEnv({ EBAY_ALERT_EMAIL: '', SUPPLIER_ORDER_ALERT_EMAIL: '' });
    try {
      await raiseAlert({ kind: 'drift_found', causeKey: `none:${r.run}`, message: `nobody ${r.run}` });
      expect(await sendPendingAlerts()).toMatchObject({ sent: 0, to: null });
      expect(mine(sg)).toHaveLength(0);
    } finally {
      b();
    }
  });

  it('a failed send stays unsent and is tried again', async () => {
    const broken = { send: vi.fn().mockRejectedValueOnce(new Error('SendGrid down')).mockImplementation((m) => sg.send(m)) };
    setSendGridForTests(broken as unknown as FakeSendGrid);
    await raiseAlert({ kind: 'token_expiring', causeKey: `retry:${r.run}`, message: `expires ${r.run}` });
    const first = await sendPendingAlerts();
    expect(first.failed).toBeGreaterThanOrEqual(1);
    await sendPendingAlerts();
    expect(mine(sg)).toHaveLength(1);
  });

  it('links an order alert to the order page and escapes the message', () => {
    const { html } = renderAlertEmail({ kind: 'ebay_tracking_missing', message: 'Tracking <missing> & late', severity: 'warning', entityType: 'order', entityId: 'o-1' });
    expect(html).toContain('Tracking &lt;missing&gt; &amp; late');
    expect(html).toContain('/orders/o-1');
  });
});

describe('the alerts SPEC lists, triggered here (others: see each section’s tests)', () => {
  it('no successful order poll for 30 minutes: raised once, resolved by a clean poll', async () => {
    const t0 = new Date();
    await patchChannelConfig(r.channelId, { lastSuccessfulOrderPollAt: t0.toISOString() });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    await runOrderPollWatch();
    vi.setSystemTime(new Date(t0.getTime() + 20 * 60_000));
    expect((await runOrderPollWatch()).stale).not.toContain(r.channelId);
    vi.setSystemTime(new Date(t0.getTime() + 31 * 60_000));
    expect((await runOrderPollWatch()).stale).toContain(r.channelId);
    await runOrderPollWatch();
    const open = await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `order_poll_stale:${r.channelId}`));
    expect(open).toHaveLength(1);
    expect(open[0]!.count).toBe(2);
    await patchChannelConfig(r.channelId, { lastSuccessfulOrderPollAt: new Date().toISOString() });
    await runOrderPollWatch();
    const [after] = await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `order_poll_stale:${r.channelId}`));
    expect(after!.resolvedAt).not.toBeNull();
  });

  it('the poll watch is quiet while order import is off', async () => {
    const off = withEnv({ EBAY_ORDER_IMPORT_ENABLED: 'false' });
    try {
      await patchChannelConfig(r.channelId, { lastSuccessfulOrderPollAt: new Date(Date.now() - 3 * 3600_000).toISOString() });
      expect((await runOrderPollWatch()).stale).toEqual([]);
    } finally {
      off();
    }
  });

  it('a listing ended or blocked by eBay: found by the nightly check, alerted once', async () => {
    const { listingId, offerId } = await listed(4);
    r.fake.offers.get(offerId)!.listing = { ...r.fake.offers.get(offerId)!.listing, listingStatus: 'EBAY_ENDED' };
    const report = await driftCheck(r.channelId);
    expect(report.differences).toEqual([expect.objectContaining({ field: 'ended', ebay: 'EBAY_ENDED' })]);
    await driftCheck(r.channelId);
    const alerts = await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `listing_ended_by_ebay:${listingId}`));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.message).toMatch(/eBay ended it/);
  });

  it('any difference found by the nightly check raises drift_found', async () => {
    const { sku } = await listed(4);
    r.fake.inventoryItems.get(sku)!.availability = { shipToLocationAvailability: { quantity: 9 } };
    await driftCheck(r.channelId);
    const alerts = await getDb().select().from(ebayAlerts).where(and(eq(ebayAlerts.channelId, r.channelId), eq(ebayAlerts.kind, 'drift_found')));
    expect(alerts).toHaveLength(1);
  });

  it('a listing eBay refuses three times raises listing_error once', async () => {
    const p = await r.product({ stock: 3 });
    await r.include('product', p);
    await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
    const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
    r.fake.inject('publishOffer', { kind: 'http', status: 400, errorId: 25009, message: 'Invalid category' }, 4);
    for (let i = 0; i < 4; i++) {
      await getDb().update(ebayListings).set({ status: 'queued' }).where(eq(ebayListings.id, l!.id));
      await publishListing(l!.id);
    }
    const alerts = await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `listing_error:${l!.id}`));
    expect(alerts).toHaveLength(1);
  });
});

describe('the digest’s eBay block', () => {
  it('with no activity, and with some', async () => {
    const quiet = await ebayDigestBlock(Date.now() + 365 * 86_400_000);
    expect(quiet).toMatchObject({ ordersImported: 0, listingsAdded: 0, listingsEnded: 0, callErrors: 0 });
    expect(ebayDigestLines({ ...quiet, connected: true, waiting: [], orderErrors: 0 })).toContain('eBay: nothing waiting for you.');

    await listed(3);
    const busy = await ebayDigestBlock();
    expect(busy.listingsAdded).toBeGreaterThanOrEqual(1);
    expect(busy.connected).toBe(true);
    const lines = ebayDigestLines({ ...busy, waiting: [{ title: 'An eBay order is close to its dispatch-by time', count: 2 }] });
    expect(lines.join(' ')).toMatch(/listed/);
    expect(lines.join(' ')).toContain('Waiting for you on eBay: An eBay order is close to its dispatch-by time (2).');
    // And it is in the digest payload.
    expect((await new DigestService().buildDigest()).ebay).toMatchObject({ connected: true });
  });
});

describe('routes behind the Activity and Listings screens', () => {
  it('GET /ebay/activity filters by listing and result; alerts can be listed and resolved', async () => {
    const { listingId } = await listed(3);
    const res = await app.inject({ method: 'GET', url: `/api/v1/ebay/activity?listingId=${listingId}`, headers: auth() });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Array<{ operation: string; status: string; entityId: string }> };
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data.every((d) => d.entityId === listingId)).toBe(true);
    expect(body.data.map((d) => d.operation)).toContain('publishOffer');
    const problems = await app.inject({ method: 'GET', url: `/api/v1/ebay/activity?listingId=${listingId}&status=problems`, headers: auth() });
    expect((problems.json() as { data: unknown[] }).data).toEqual([]);

    const { id } = await raiseAlert({ kind: 'drift_found', causeKey: `route:${r.run}`, message: `route ${r.run}`, channelId: r.channelId });
    const list = await app.inject({ method: 'GET', url: '/api/v1/ebay/alerts', headers: auth() });
    expect((list.json() as { data: Array<{ id: string; title: string }> }).data.find((a) => a.id === id)).toMatchObject({ title: 'The nightly eBay check found differences' });
    expect((await app.inject({ method: 'POST', url: `/api/v1/ebay/alerts/${id}/resolve`, headers: auth() })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/v1/ebay/alerts/${id}/resolve`, headers: auth() })).statusCode).toBe(404);
  });

  it('listings carry our quantity, the delivery cost; bulk end sets Never and ends on eBay; bulk sync sends', async () => {
    const a = await listed(4);
    const b = await listed(6);
    await r.setStock(a.productId, 2);
    const res = await app.inject({ method: 'GET', url: `/api/v1/ebay/channels/${r.channelId}/listings`, headers: auth() });
    const rows = (res.json() as { data: Array<{ id: string; quantity: number; ourQuantity: number; deliveryCost: string | null }> }).data;
    expect(rows.find((x) => x.id === a.listingId)).toMatchObject({ quantity: 4, ourQuantity: 2 });
    expect(rows.find((x) => x.id === b.listingId)).toMatchObject({ quantity: 6, ourQuantity: 6 });
    expect(rows.find((x) => x.id === a.listingId)!.deliveryCost).not.toBeNull();

    const sync = await app.inject({ method: 'POST', url: `/api/v1/ebay/channels/${r.channelId}/listings/bulk`, headers: auth(), payload: { action: 'sync', listingIds: [a.listingId] } });
    expect(sync.json()).toMatchObject({ data: { action: 'sync', synced: 1 } });
    expect(r.fake.quantityOf(a.sku)).toBe(2);

    const end = await app.inject({ method: 'POST', url: `/api/v1/ebay/channels/${r.channelId}/listings/bulk`, headers: auth(), payload: { action: 'end', listingIds: [b.listingId] } });
    expect(end.json()).toMatchObject({ data: { action: 'end', products: 1, outcomes: { ended: 1 } } });
    const [s] = await getDb().select().from(productListingSettings).where(and(eq(productListingSettings.productId, b.productId), eq(productListingSettings.channelId, r.channelId)));
    expect(s!.listingMode).toBe('never');
    expect(r.fake.activeListings().map((l) => l.offerId)).not.toContain(b.offerId);

    const bad = await app.inject({ method: 'POST', url: `/api/v1/ebay/channels/${r.channelId}/listings/bulk`, headers: auth(), payload: { action: 'set-mode', listingIds: [a.listingId] } });
    expect(bad.statusCode).toBe(400);
  });
});

describe('connector tools', () => {
  const tool = (name: string) => ADMIN_TOOLS.find((t) => t.name === name)!;

  it('admin_ebay_status, admin_ebay_listings and admin_ebay_order_errors call routes that return the documented shape', async () => {
    await listed(3);
    for (const [name, args] of [
      ['admin_ebay_status', {}],
      ['admin_ebay_listings', { status: 'active', channelId: r.channelId }],
      ['admin_ebay_order_errors', {}],
    ] as const) {
      const call = tool(name).call(args, {} as never) as { method: string; path: string; query?: Record<string, unknown> };
      expect(call.method).toBe('GET');
      const qs = new URLSearchParams(Object.entries(call.query ?? {}).map(([k, v]) => [k, String(v)])).toString();
      const res = await app.inject({ method: 'GET', url: `/api/v1${call.path}${qs ? `?${qs}` : ''}`, headers: auth() });
      expect(res.statusCode, name).toBe(200);
      const body = res.json() as { success: boolean; data: unknown };
      expect(body.success).toBe(true);
      if (name === 'admin_ebay_status') {
        expect(body.data).toMatchObject({ environment: 'sandbox', switches: expect.any(Object), channels: expect.any(Array), openAlerts: expect.any(Array), orderErrors: expect.any(Number) });
        const me = (body.data as { channels: Array<{ channelId: string }> }).channels.find((c) => c.channelId === r.channelId);
        expect(me).toMatchObject({ connected: true, paused: false, listings: { active: 1 } });
      } else if (name === 'admin_ebay_listings') {
        expect((body.data as Array<Record<string, unknown>>)[0]).toMatchObject({ status: 'active', quantity: 3, ourQuantity: 3, ebayUrl: expect.stringContaining('ebay') });
      } else {
        expect(Array.isArray(body.data)).toBe(true);
      }
    }
  });
});

describe('bug-fix pass', () => {
  it('turning order import on after a long time off gives the poll 30 minutes before alerting', async () => {
    const off = withEnv({ EBAY_ORDER_IMPORT_ENABLED: 'false' });
    await patchChannelConfig(r.channelId, { lastSuccessfulOrderPollAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    await runOrderPollWatch();
    off();
    const t0 = new Date();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    expect((await runOrderPollWatch()).stale).not.toContain(r.channelId);
    vi.setSystemTime(new Date(t0.getTime() + 10 * 60_000));
    expect((await runOrderPollWatch()).stale).not.toContain(r.channelId);
    vi.setSystemTime(new Date(t0.getTime() + 31 * 60_000));
    expect((await runOrderPollWatch()).stale).toContain(r.channelId);
  });

  it('cancellation, return and inquiry events held while import was off are replayed by the order poll once it is on', async () => {
    const { WAITS_FOR_IMPORT } = await import('./jobs/handlers.js');
    const { ebayNotifications } = await import('../../db/schema/index.js');
    const { processNotification, replayNotification } = await import('./inbox.js');
    const { randomUUID } = await import('node:crypto');
    // The poll replays every order topic (it calls replayWaiting for each of these).
    expect(WAITS_FOR_IMPORT).toEqual(expect.arrayContaining(['ORDER_CONFIRMATION', 'ORDER_CANCELLATION_ACTIVITY', 'ORDER_RETURN_ACTIVITY', 'ORDER_INQUIRY_ACTIVITY']));
    // Only this test's rows are replayed here: the poll's replay is global and other files share the database.
    const off = withEnv({ EBAY_ORDER_IMPORT_ENABLED: 'false' });
    const rows: string[] = [];
    for (const topic of ['ORDER_CANCELLATION_ACTIVITY', 'ORDER_RETURN_ACTIVITY']) {
      const [row] = await getDb()
        .insert(ebayNotifications)
        .values({ companyId: getSingletonCompanyId(), notificationId: randomUUID(), topic, payload: { metadata: { topic }, notification: { data: { orderReturn: { returnId: `rt-${r.run}` }, orderCancellation: { cancellationId: `cx-${r.run}`, cancellationLineItems: [{ orderId: `27-${r.run}-none` }] } } } } })
        .returning();
      expect(await processNotification(row!.id)).toBe('held');
      rows.push(row!.id);
    }
    off();
    for (const id of rows) await replayNotification(id);
    const after = await getDb().select().from(ebayNotifications).where(inArray(ebayNotifications.id, rows));
    // The return is processed; the cancellation's order is unknown, so it waits for the import.
    expect(after.find((a) => a.topic === 'ORDER_RETURN_ACTIVITY')!.status).toBe('processed');
    expect(after.find((a) => a.topic === 'ORDER_CANCELLATION_ACTIVITY')).toMatchObject({ status: 'held', attempts: 1 });
    await getDb().delete(ebayNotifications).where(inArray(ebayNotifications.id, rows));
  });
});
