/**
 * Section 8 against the test database and the fake eBay: tracking upload per
 * parcel, supplier parcels, idempotency, the courier map, missing tracking,
 * the switch, the dispatch email and the late-dispatch alert.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, like } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import {
  customerOrders,
  domainEvents,
  ebayAlerts,
  ebayListingItems,
  ebayListings,
  ebayOrderLinks,
  ebaySyncLog,
  invoiceLines,
  invoices,
  orderHolds,
  orderLines,
  orderNotes,
  pickNotes,
  stockItems,
  supplierOrders,
  supplierProducts,
  suppliers,
} from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import type { EbayOrder } from '../../integrations/ebay/index.js';
import { handlersFor } from '../../worker/registry.js';
import { sendDispatchEmail } from '../shipping/dispatch-email.js';
import { PickNoteService } from '../shipping/pick-note.service.js';
import { ShipOrderService } from '../shipping/ship-order.service.js';
import { ShippingLabelService } from '../shipping/shipping-label.service.js';
import { InvoiceDocumentService } from '../orders/invoice-document.service.js';
import { queueSupplierOrders } from '../suppliers/supplier-order-routing.js';
import { DropshipSupplierService } from '../suppliers/supplier-dropship.service.js';
import { carrierCodeFor, cleanTrackingNumber } from './carriers.js';
import { fulfilmentKey, fulfilmentStatus, pushFulfilment, requestFulfilmentPush, runDispatchWatch, sweepPendingFulfilments } from './fulfilment.service.js';
import { importEbayOrder } from './order-import.service.js';
import { patchChannelSettings, setPaused } from './ebay-channels.js';
import { makeListingRig, withEnv, type ListingRig } from './testing.js';

const COMPANY = getSingletonCompanyId();
const fixture = (): EbayOrder => JSON.parse(readFileSync(resolve(process.cwd(), 'test/fixtures/ebay/order-basic.json'), 'utf8'));

let r: ListingRig;
let restore: () => void;
let dir: string;
const madeSuppliers: string[] = [];

beforeEach(async () => {
  r = await makeListingRig();
  restore = withEnv({ EBAY_ORDER_IMPORT_ENABLED: 'true', EBAY_FULFILMENT_PUSH_ENABLED: 'true' });
  dir = mkdtempSync(join(tmpdir(), 'ebay-ff-'));
});

afterEach(async () => {
  vi.useRealTimers();
  restore();
  rmSync(dir, { recursive: true, force: true });
  const db = getDb();
  const links = await db.select().from(ebayOrderLinks).where(eq(ebayOrderLinks.channelId, r.channelId));
  const orderIds = links.map((l) => l.orderId);
  if (orderIds.length) {
    await db.delete(ebaySyncLog).where(inArray(ebaySyncLog.entityId, orderIds));
    await db.delete(ebayAlerts).where(inArray(ebayAlerts.entityId, orderIds));
    await db.delete(domainEvents).where(inArray(domainEvents.aggregateId, orderIds));
    await db.delete(ebayOrderLinks).where(inArray(ebayOrderLinks.orderId, orderIds));
    await db.delete(supplierOrders).where(inArray(supplierOrders.customerOrderId, orderIds));
    await db.delete(orderHolds).where(inArray(orderHolds.orderId, orderIds));
    await db.delete(orderNotes).where(inArray(orderNotes.orderId, orderIds));
    await db.delete(pickNotes).where(inArray(pickNotes.orderId, orderIds));
    const invs = await db.select({ id: invoices.id }).from(invoices).where(inArray(invoices.orderId, orderIds));
    if (invs.length) {
      await db.delete(invoiceLines).where(inArray(invoiceLines.invoiceId, invs.map((i) => i.id)));
      await db.delete(invoices).where(inArray(invoices.id, invs.map((i) => i.id)));
    }
    await db.update(stockItems).set({ status: 'IN_STOCK', salesOrderId: null, bookedOutDate: null }).where(inArray(stockItems.salesOrderId, orderIds));
    await db.delete(orderLines).where(inArray(orderLines.orderId, orderIds));
    await db.delete(customerOrders).where(inArray(customerOrders.id, orderIds));
  }
  await db.delete(ebayListingItems).where(eq(ebayListingItems.channelId, r.channelId));
  await db.delete(ebayListings).where(eq(ebayListings.channelId, r.channelId));
  for (const s of madeSuppliers.splice(0)) {
    await db.delete(supplierProducts).where(eq(supplierProducts.supplierId, s));
    await db.delete(suppliers).where(eq(suppliers.id, s));
  }
  await r.cleanupListing();
});

const ship = () =>
  new ShipOrderService({
    labels: new ShippingLabelService({ labelsDir: dir, enabled: false }),
    pickNotes: new PickNoteService({ dir: join(dir, 'pick-notes') }),
    invoiceDocs: new InvoiceDocumentService({ dir: join(dir, 'invoices') }),
  });

async function onEbay(productId: string, sku: string) {
  const db = getDb();
  const [l] = await db.insert(ebayListings).values({ companyId: COMPANY, channelId: r.channelId, kind: 'single', productId, status: 'active', ebayListingId: `11${Math.floor(Math.random() * 1e9)}` }).returning();
  await db.insert(ebayListingItems).values({ listingId: l!.id, channelId: r.channelId, productId, sku, offerId: `of-${sku}`, lastPushedQty: 5, lastPushedPrice: '19.99', currency: 'GBP', state: 'active' });
}

async function dropshipSupplier(productId: string) {
  const db = getDb();
  const [s] = await db
    .insert(suppliers)
    .values({ companyId: COMPANY, name: `DS ${r.run}`, slug: `ds-${r.run}-${randomUUID().slice(0, 4)}`, connectorKind: 'STUB', apiBaseUrl: 'https://stub.invalid/', apiKeyEnc: new DropshipSupplierService().encryptApiKey('k'), isDropshipActive: true, stockBuffer: 0 })
    .returning();
  madeSuppliers.push(s!.id);
  await db.insert(supplierProducts).values({ companyId: COMPANY, productId, supplierId: s!.id, supplierSku: `S-${productId.slice(0, 6)}`, costGbp: '5.00', lastKnownStock: 40, lastPolledAt: new Date() });
  return s!.id;
}

/** Imports an eBay order for these lines; returns our order id and the eBay order. */
async function imported(lines: Array<{ sku: string; qty: number }>, over: Partial<EbayOrder> = {}) {
  const o = fixture();
  o.orderId = `27-${randomUUID().slice(0, 8)}-${randomUUID().slice(0, 5)}`;
  o.buyer!.username = `buyer_${randomUUID().slice(0, 6)}`;
  o.lastModifiedDate = new Date().toISOString();
  o.lineItems = lines.map((l, i) => ({
    ...fixture().lineItems[0]!,
    lineItemId: `${o.orderId}-${i + 1}`,
    sku: l.sku,
    quantity: l.qty,
    lineItemCost: { value: (19.99 * l.qty).toFixed(2), currency: 'GBP' },
  }));
  const order = { ...o, ...over };
  r.fake.addOrder(order);
  const out = await importEbayOrder(r.channelId, order.orderId);
  expect(out.status).toBe('imported');
  return { orderId: (out as { orderId: string }).orderId, ebay: order };
}

/** Ship the warehouse part the way the dispatch screen does: own label, pick note, Ship. */
async function shipWarehouse(orderId: string, courierName = 'Royal Mail Tracked 48', trackingNumber = 'AB 1234 5678 9GB') {
  const s = ship();
  await s.setOwnLabel(orderId, COMPANY, { courierName, trackingNumber });
  await new PickNoteService({ dir: join(dir, 'pick-notes') }).generate(orderId, COMPANY);
  return s.ship(orderId, COMPANY);
}

async function markSupplierShipped(orderId: string, carrier: string | null, tracking: string | null) {
  await queueSupplierOrders(orderId, COMPANY);
  await getDb()
    .update(supplierOrders)
    .set({ status: 'SHIPPED', shippedAt: new Date(), trackingCarrier: carrier, trackingNumber: tracking })
    .where(eq(supplierOrders.customerOrderId, orderId));
  const [so] = await getDb().select().from(supplierOrders).where(eq(supplierOrders.customerOrderId, orderId));
  return so!;
}

const notes = async (orderId: string) => (await getDb().select().from(orderNotes).where(eq(orderNotes.orderId, orderId))).map((n) => n.note);

describe('done when: shipping an imported order puts tracking on the order in the fake', () => {
  it('one parcel: one fulfilment with the right lines, courier and number', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `WH-${r.run}`, qty: 2 }]);
    await shipWarehouse(orderId);
    // Shipping emits order.dispatched, which the worker routes to the push.
    const events = await getDb().select().from(domainEvents).where(and(eq(domainEvents.aggregateId, orderId), eq(domainEvents.eventType, 'order.dispatched')));
    expect(events).toHaveLength(1);
    expect(handlersFor('order.dispatched')).toContain('ebay-fulfilment-push');

    const out = await pushFulfilment(orderId);
    expect(out).toMatchObject({ status: 'done', allSent: true, parcels: [{ key: 'wh', outcome: 'sent', carrierCode: 'RoyalMail' }] });
    expect(r.fake.fulfillments.get(ebay.orderId)).toEqual([
      expect.objectContaining({ lineItems: [{ lineItemId: `${ebay.orderId}-1`, quantity: 2 }], shippingCarrierCode: 'RoyalMail', trackingNumber: 'AB123456789GB' }),
    ]);
    const [link] = await getDb().select().from(ebayOrderLinks).where(eq(ebayOrderLinks.orderId, orderId));
    expect(link!.fulfilmentPushedAt).not.toBeNull();
    const status = await fulfilmentStatus(orderId);
    expect(status).toEqual([expect.objectContaining({ key: 'wh', status: 'succeeded', sentAt: expect.any(Date) })]);
  });

  it('a warehouse parcel and a supplier parcel: two fulfilments, each with its own lines', async () => {
    const wh = await r.product({ stock: 5 });
    const ds = await r.product({ stock: 0 });
    await dropshipSupplier(ds);
    await onEbay(wh, `WH-${r.run}`);
    await onEbay(ds, `DS-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `WH-${r.run}`, qty: 1 }, { sku: `DS-${r.run}`, qty: 3 }]);

    // The supplier ships first: its parcel goes on its own, the warehouse one waits.
    const so = await markSupplierShipped(orderId, 'DPD', '15501234567890');
    expect(await requestFulfilmentPush(orderId, 'supplier-shipped')).toBe(true);
    const first = await pushFulfilment(orderId);
    expect(first).toMatchObject({ status: 'done', allSent: false });
    expect((first as { parcels: unknown[] }).parcels).toEqual(
      expect.arrayContaining([{ key: 'wh', outcome: 'not-shipped' }, expect.objectContaining({ key: `so:${so.id}`, outcome: 'sent', carrierCode: 'DPD' })]),
    );

    await shipWarehouse(orderId, 'Parcelforce', 'PF123456789GB');
    expect(await pushFulfilment(orderId)).toMatchObject({ status: 'done', allSent: true });
    const ff = r.fake.fulfillments.get(ebay.orderId)!;
    expect(ff).toHaveLength(2);
    expect(ff.find((f) => f.trackingNumber === '15501234567890')!.lineItems).toEqual([{ lineItemId: `${ebay.orderId}-2`, quantity: 3 }]);
    expect(ff.find((f) => f.trackingNumber === 'PF123456789GB')).toMatchObject({ shippingCarrierCode: 'Parcelforce', lineItems: [{ lineItemId: `${ebay.orderId}-1`, quantity: 1 }] });
  });

  it('a drop-ship-only order shipped through shipDropShipOrder sends the supplier tracking', async () => {
    const ds = await r.product({ stock: 0 });
    await dropshipSupplier(ds);
    await onEbay(ds, `DS-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `DS-${r.run}`, qty: 1 }]);
    await markSupplierShipped(orderId, 'Evri', 'H00A1B2C3D4E5F');
    const outcome = await ship().shipDropShipOrder(orderId, COMPANY, { courierName: 'Evri', trackingNumber: 'H00A1B2C3D4E5F' });
    expect(outcome.shipped).toBe(true);
    await pushFulfilment(orderId);
    expect(r.fake.fulfillments.get(ebay.orderId)).toEqual([expect.objectContaining({ shippingCarrierCode: 'Hermes', trackingNumber: 'H00A1B2C3D4E5F' })]);
  });
});

describe('never twice', () => {
  it('the job run twice leaves one fulfilment per parcel', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await shipWarehouse(orderId);
    await pushFulfilment(orderId);
    expect(await pushFulfilment(orderId)).toMatchObject({ parcels: [{ key: 'wh', outcome: 'already-sent' }] });
    expect(r.fake.fulfillments.get(ebay.orderId)).toHaveLength(1);
    expect(r.fake.callsTo('createShippingFulfillment')).toHaveLength(1);
  });

  it('a retry after an unknown outcome reads eBay back and does not send again', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await shipWarehouse(orderId);
    r.fake.inject('createShippingFulfillment', { kind: 'apply-then-timeout' });
    await expect(pushFulfilment(orderId)).rejects.toThrow();
    const [row] = await getDb().select().from(ebaySyncLog).where(eq(ebaySyncLog.idempotencyKey, fulfilmentKey(orderId, 'wh')));
    expect(row!.status).toBe('ambiguous');
    expect(await pushFulfilment(orderId)).toMatchObject({ status: 'done', allSent: true });
    expect(r.fake.fulfillments.get(ebay.orderId)).toHaveLength(1);
    expect(r.fake.callsTo('getShippingFulfillments')).toHaveLength(1);
  });
});

describe('couriers and tracking numbers', () => {
  it('an unmapped courier is sent as Other and flagged on the order', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await shipWarehouse(orderId, 'Bob’s Van Hire', 'BOB123');
    expect(await pushFulfilment(orderId)).toMatchObject({ parcels: [{ key: 'wh', outcome: 'sent', carrierCode: 'Other', unmappedCourier: 'Bob’s Van Hire' }] });
    expect(r.fake.fulfillments.get(ebay.orderId)![0]).toMatchObject({ shippingCarrierCode: 'Other', trackingNumber: 'BOB123' });
    expect((await notes(orderId)).some((n) => n.includes('Bob’s Van Hire') && n.includes('courier map'))).toBe(true);
  });

  it('the courier map on the channel wins, and Royal Mail service names map by prefix', async () => {
    expect(carrierCodeFor('Royal Mail Tracked 48')).toEqual({ code: 'RoyalMail', mapped: true });
    expect(carrierCodeFor('dpd uk')).toEqual({ code: 'DPD', mapped: true });
    expect(carrierCodeFor('')).toEqual({ code: 'Other', mapped: false });
    expect(cleanTrackingNumber(' A1B2-C3D4 ')).toBe('A1B2C3D4');
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    await patchChannelSettings(r.channelId, { carrierMap: { 'Bob’s Van Hire': 'BobsVans' } });
    const { orderId } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await shipWarehouse(orderId, 'Bob’s Van Hire', 'BOB123');
    expect(await pushFulfilment(orderId)).toMatchObject({ parcels: [{ outcome: 'sent', carrierCode: 'BobsVans' }] });
  });

  it('a missing tracking number sends nothing, flags the order and raises the alert once', async () => {
    const ds = await r.product({ stock: 0 });
    await dropshipSupplier(ds);
    await onEbay(ds, `DS-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `DS-${r.run}`, qty: 1 }]);
    await markSupplierShipped(orderId, 'DPD', null);
    expect(await pushFulfilment(orderId)).toMatchObject({ parcels: [expect.objectContaining({ outcome: 'no-tracking' })] });
    await pushFulfilment(orderId);
    expect(r.fake.fulfillments.get(ebay.orderId)).toBeUndefined();
    expect(r.fake.callsTo('createShippingFulfillment')).toHaveLength(0);
    const alerts = await getDb().select().from(ebayAlerts).where(and(eq(ebayAlerts.entityId, orderId), eq(ebayAlerts.kind, 'ebay_tracking_missing')));
    expect(alerts).toHaveLength(1);
    expect((await notes(orderId)).filter((n) => n.includes('no tracking number'))).toHaveLength(1);
    expect(await fulfilmentStatus(orderId)).toEqual([expect.objectContaining({ status: 'no_tracking' })]);

    // The tracking number turns up; Send again sends it and closes the alert.
    await getDb().update(supplierOrders).set({ trackingNumber: '15509999' }).where(eq(supplierOrders.customerOrderId, orderId));
    expect(await pushFulfilment(orderId)).toMatchObject({ allSent: true });
    const [a] = await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.id, alerts[0]!.id));
    expect(a!.resolvedAt).not.toBeNull();
  });

  it('eBay refusing the tracking raises an alert and does not throw', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await shipWarehouse(orderId);
    r.fake.inject('createShippingFulfillment', { kind: 'http', status: 400, errorId: 32100, message: 'Invalid tracking number' });
    expect(await pushFulfilment(orderId)).toMatchObject({ parcels: [expect.objectContaining({ outcome: 'failed' })], allSent: false });
    const alerts = await getDb().select().from(ebayAlerts).where(and(eq(ebayAlerts.entityId, orderId), eq(ebayAlerts.kind, 'ebay_fulfilment_failed')));
    expect(alerts).toHaveLength(1);
  });
});

describe('switches and other orders', () => {
  it('EBAY_FULFILMENT_PUSH_ENABLED=false sends nothing', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await shipWarehouse(orderId);
    const off = withEnv({ EBAY_FULFILMENT_PUSH_ENABLED: 'false' });
    try {
      expect(await pushFulfilment(orderId)).toEqual({ status: 'refused', reason: 'EBAY_FULFILMENT_PUSH_ENABLED is off' });
    } finally {
      off();
    }
    expect(r.fake.callsTo('createShippingFulfillment')).toHaveLength(0);
    expect(r.fake.fulfillments.get(ebay.orderId)).toBeUndefined();
  });

  it('a non-eBay order is left alone: no push, no event', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    // The same order with its eBay link gone stands in for a storefront order.
    const [link] = await getDb().delete(ebayOrderLinks).where(eq(ebayOrderLinks.orderId, orderId)).returning();
    try {
      expect(await pushFulfilment(orderId)).toEqual({ status: 'not-ebay' });
      expect(await requestFulfilmentPush(orderId, 'supplier-shipped')).toBe(false);
      const ev = await getDb().select().from(domainEvents).where(and(eq(domainEvents.aggregateId, orderId), eq(domainEvents.eventType, 'ebay.fulfilment_push_requested')));
      expect(ev).toHaveLength(0);
    } finally {
      await getDb().insert(ebayOrderLinks).values(link!);
    }
  });

  it('no dispatch email for an eBay order; one for a storefront order', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await shipWarehouse(orderId);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const deps = { fetch: fetchMock as unknown as typeof fetch, storeBaseUrl: 'http://store.test', storeKey: 'key' };
    expect(await sendDispatchEmail(orderId, COMPANY, deps)).toBe('marketplace-order');
    expect(fetchMock).not.toHaveBeenCalled();
    await getDb().update(customerOrders).set({ sourceChannel: 'API' }).where(eq(customerOrders.id, orderId));
    expect(await sendDispatchEmail(orderId, COMPANY, deps)).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('late dispatch', () => {
  it('alerts once for an order within 24 hours of dispatch-by and not shipped; resolves when it ships', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    const [link] = await getDb().select().from(ebayOrderLinks).where(eq(ebayOrderLinks.orderId, orderId));
    const shipBy = link!.shipBy!;

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(shipBy.getTime() - 48 * 3600_000));
    await runDispatchWatch();
    const mine = () => getDb().select().from(ebayAlerts).where(and(eq(ebayAlerts.entityId, orderId), like(ebayAlerts.causeKey, 'ebay_dispatch_late:%')));
    expect(await mine()).toHaveLength(0);

    vi.setSystemTime(new Date(shipBy.getTime() - 20 * 3600_000));
    await runDispatchWatch();
    vi.setSystemTime(new Date(shipBy.getTime() - 2 * 3600_000));
    await runDispatchWatch();
    const raised = await mine();
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ kind: 'ebay_dispatch_late', resolvedAt: null });
    vi.useRealTimers();

    await shipWarehouse(orderId);
    await runDispatchWatch();
    expect((await mine())[0]!.resolvedAt).not.toBeNull();
  });
});

describe('bug-fix pass', () => {
  it('a parcel shipped while the channel was paused is sent by the sweep once it resumes; a refused one is not resent', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await setPaused(r.channelId, true);
    await shipWarehouse(orderId);
    expect(await pushFulfilment(orderId)).toMatchObject({ status: 'refused' });
    await setPaused(r.channelId, false);
    expect(await sweepPendingFulfilments({ channelId: r.channelId })).toMatchObject({ pushed: 1 });
    expect(r.fake.fulfillments.get(ebay.orderId)).toHaveLength(1);
    expect(await sweepPendingFulfilments({ channelId: r.channelId })).toMatchObject({ pushed: 0 });

    // A parcel eBay refused waits for a person (Send again), not the hourly sweep.
    const q = await r.product({ stock: 5 });
    await onEbay(q, `WH2-${r.run}`);
    const second = await imported([{ sku: `WH2-${r.run}`, qty: 1 }]);
    await shipWarehouse(second.orderId);
    r.fake.inject('createShippingFulfillment', { kind: 'http', status: 400, errorId: 32100, message: 'Invalid tracking number' });
    await pushFulfilment(second.orderId);
    r.fake.resetCalls();
    expect(await sweepPendingFulfilments({ channelId: r.channelId })).toMatchObject({ pushed: 0 });
    expect(r.fake.callsTo('createShippingFulfillment')).toHaveLength(0);
  });

  it('the shipped date sent to eBay is never in the future', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await shipWarehouse(orderId);
    const shipped = (await getDb().select({ d: customerOrders.shippedDate }).from(customerOrders).where(eq(customerOrders.id, orderId)))[0]!.d;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${String(shipped)}T07:30:00.000Z`));
    await pushFulfilment(orderId);
    vi.useRealTimers();
    const sent = r.fake.fulfillments.get(ebay.orderId)![0]!.shippedDate!;
    expect(Date.parse(sent)).toBeLessThanOrEqual(Date.parse(`${String(shipped)}T07:30:00.000Z`));
  });
});

describe('bug bash', () => {
  it('a parcel that was only rate-limited is sent by the sweep once the window has passed', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WH-${r.run}`);
    const { orderId, ebay } = await imported([{ sku: `WH-${r.run}`, qty: 1 }]);
    await shipWarehouse(orderId);
    r.fake.inject('createShippingFulfillment', { kind: 'rate-limit', resetInMs: 60_000 });
    await expect(pushFulfilment(orderId)).rejects.toThrow();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 61_000));
    expect(await sweepPendingFulfilments({ channelId: r.channelId })).toMatchObject({ pushed: 1 });
    vi.useRealTimers();
    expect(r.fake.fulfillments.get(ebay.orderId)).toHaveLength(1);
  });
});
