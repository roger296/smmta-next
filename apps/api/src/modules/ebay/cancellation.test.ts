/**
 * Section 9 against the test database and the fake eBay: buyer cancellations
 * approved or held, completed and declined cancellations, both routes,
 * repeats, a cancellation before import, supplier orders, Cancellation API
 * errors, stock, the reminder, credit notes and Cancel on eBay.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import {
  creditNoteLines,
  creditNotes,
  customerOrders,
  domainEvents,
  ebayAlerts,
  ebayListingItems,
  ebayListings,
  ebayNotifications,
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
import { OrderService } from '../orders/order.service.js';
import { PickNoteService } from '../shipping/pick-note.service.js';
import { ShipOrderService } from '../shipping/ship-order.service.js';
import { ShippingLabelService } from '../shipping/shipping-label.service.js';
import { InvoiceDocumentService } from '../orders/invoice-document.service.js';
import { queueSupplierOrders } from '../suppliers/supplier-order-routing.js';
import { DropshipSupplierService } from '../suppliers/supplier-dropship.service.js';
import { CANCEL_HOLDER, cancelOnEbay, checkCancellation, runCancellationReminders } from './cancellation.service.js';
import { evaluateChannel } from './evaluate.service.js';
import { publishListing } from './publish.service.js';
import { processNotification } from './inbox.js';
import { importEbayOrder, pollOrders } from './order-import.service.js';
import { handleStockLevelChanged, reconcile } from './stock-sync.service.js';
import { loadEbayChannel, patchChannelSettings, setPaused } from './ebay-channels.js';
import { makeListingRig, withEnv, type ListingRig } from './testing.js';

const COMPANY = getSingletonCompanyId();
let r: ListingRig;
let restore: () => void;
let dir: string;
const madeSuppliers: string[] = [];

beforeEach(async () => {
  r = await makeListingRig();
  restore = withEnv({ EBAY_LISTING_MODE: 'live', EBAY_STOCK_PUSH_ENABLED: 'true', EBAY_ORDER_IMPORT_ENABLED: 'true', EBAY_CANCEL_AUTO_APPROVE: 'true' });
  dir = mkdtempSync(join(tmpdir(), 'ebay-cx-'));
});

afterEach(async () => {
  vi.useRealTimers();
  restore();
  rmSync(dir, { recursive: true, force: true });
  const db = getDb();
  const links = await db.select().from(ebayOrderLinks).where(eq(ebayOrderLinks.channelId, r.channelId));
  const orderIds = links.map((l) => l.orderId);
  await db.delete(ebayNotifications).where(and(eq(ebayNotifications.topic, 'ORDER_CANCELLATION_ACTIVITY'), sql`${ebayNotifications.payload}::text like ${`%${r.run}%`}`));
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
      const ids = invs.map((i) => i.id);
      const cns = await db.select({ id: creditNotes.id }).from(creditNotes).where(inArray(creditNotes.invoiceId, ids));
      if (cns.length) {
        await db.delete(creditNoteLines).where(inArray(creditNoteLines.creditNoteId, cns.map((c) => c.id)));
        await db.delete(creditNotes).where(inArray(creditNotes.id, cns.map((c) => c.id)));
      }
      await db.delete(invoiceLines).where(inArray(invoiceLines.invoiceId, ids));
      await db.delete(invoices).where(inArray(invoices.id, ids));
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

/** A product listed for real in the fake (so its eBay quantity can be read). */
async function listed(stock: number, opts: Parameters<ListingRig['product']>[0] = {}) {
  const p = await r.product({ stock, ...opts });
  await r.include('product', p);
  await evaluateChannel(await loadEbayChannel(r.channelId), { productIds: [p] });
  const [l] = await getDb().select().from(ebayListings).where(and(eq(ebayListings.channelId, r.channelId), eq(ebayListings.productId, p)));
  expect(await publishListing(l!.id)).toBe('published');
  const [item] = await getDb().select().from(ebayListingItems).where(eq(ebayListingItems.listingId, l!.id));
  return { productId: p, sku: item!.sku };
}

/** A buyer buys on eBay and the order is imported (allocated). */
async function bought(sku: string, qty = 1) {
  const order = r.fake.buy(sku, qty, { orderId: `27-${r.run}-${randomUUID().slice(0, 6)}`, buyer: `buyer_${randomUUID().slice(0, 6)}` });
  const out = await importEbayOrder(r.channelId, order.orderId);
  expect(out.status).toBe('imported');
  return { orderId: (out as { orderId: string }).orderId, ebayOrderId: order.orderId };
}

async function orderOf(orderId: string) {
  const [o] = await getDb().select().from(customerOrders).where(eq(customerOrders.id, orderId));
  return o!;
}
const allocated = async (orderId: string) => getDb().select().from(stockItems).where(and(eq(stockItems.salesOrderId, orderId), eq(stockItems.status, 'ALLOCATED')));
const liveHold = async (orderId: string) => getDb().select().from(orderHolds).where(and(eq(orderHolds.orderId, orderId), eq(orderHolds.holderKey, CANCEL_HOLDER), isNull(orderHolds.releasedAt)));
const alertsOf = async (orderId: string, kind: string) => getDb().select().from(ebayAlerts).where(and(eq(ebayAlerts.entityId, orderId), eq(ebayAlerts.kind, kind)));
const notes = async (orderId: string) => (await getDb().select().from(orderNotes).where(eq(orderNotes.orderId, orderId))).map((n) => n.note);

/** A drop-ship product on the SKU map, and an eBay order for it imported (no warehouse stock). */
async function dropshipOrder() {
  const db = getDb();
  const p = await r.product({ stock: 0 });
  const [s] = await db
    .insert(suppliers)
    .values({ companyId: COMPANY, name: `DS ${r.run}`, slug: `ds-${r.run}-${randomUUID().slice(0, 4)}`, connectorKind: 'STUB', apiBaseUrl: 'https://stub.invalid/', apiKeyEnc: new DropshipSupplierService().encryptApiKey('k'), isDropshipActive: true, stockBuffer: 0 })
    .returning();
  madeSuppliers.push(s!.id);
  await db.insert(supplierProducts).values({ companyId: COMPANY, productId: p, supplierId: s!.id, supplierSku: `S-${p.slice(0, 6)}`, costGbp: '5.00', lastKnownStock: 40, lastPolledAt: new Date() });
  const sku = `DS-${r.run}`;
  const [l] = await db.insert(ebayListings).values({ companyId: COMPANY, channelId: r.channelId, kind: 'single', productId: p, status: 'active', ebayListingId: `11${Math.floor(Math.random() * 1e9)}` }).returning();
  await db.insert(ebayListingItems).values({ listingId: l!.id, channelId: r.channelId, productId: p, sku, offerId: `of-${sku}`, lastPushedQty: 5, lastPushedPrice: '19.99', currency: 'GBP', state: 'active' });
  // The fake needs the item to sell it.
  r.fake.inventoryItems.set(sku, { sku, availability: { shipToLocationAvailability: { quantity: 5 } }, product: { title: 'Drop-ship tee' } } as never);
  return bought(sku);
}

const ship = () =>
  new ShipOrderService({
    labels: new ShippingLabelService({ labelsDir: dir, enabled: false }),
    pickNotes: new PickNoteService({ dir: join(dir, 'pick-notes') }),
    invoiceDocs: new InvoiceDocumentService({ dir: join(dir, 'invoices') }),
  });

describe('done when: a buyer cancellation in the fake cancels the order and frees its stock', () => {
  it('automatic approval on: approved on eBay, cancelled here, stock released', async () => {
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku, 2);
    expect(await allocated(orderId)).toHaveLength(2);
    const cx = r.fake.requestCancellation(ebayOrderId);

    const out = await checkCancellation(r.channelId, ebayOrderId);
    expect(out).toMatchObject({ status: 'applied', event: { kind: 'requested', cancellationId: cx.cancellationId }, action: 'approve', result: 'approved' });
    expect(r.fake.cancellations.get(cx.cancellationId)!.status).toBe('COMPLETED');
    expect((await orderOf(orderId)).status).toBe('CANCELLED');
    expect(await allocated(orderId)).toHaveLength(0);
    expect((await notes(orderId)).some((n) => n.includes('approved on eBay automatically'))).toBe(true);
  });

  it('automatic approval off: the order is held, with an alert, and nothing is sent', async () => {
    const off = withEnv({ EBAY_CANCEL_AUTO_APPROVE: 'false' });
    try {
      const { sku } = await listed(5);
      const { orderId, ebayOrderId } = await bought(sku);
      r.fake.requestCancellation(ebayOrderId);
      expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ action: 'hold', result: 'held' });
      expect((await orderOf(orderId)).status).toBe('ALLOCATED');
      expect(await liveHold(orderId)).toHaveLength(1);
      expect(await alertsOf(orderId, 'ebay_cancellation_held')).toHaveLength(1);
      expect(r.fake.callsTo('approveContractCancellation')).toHaveLength(0);
    } finally {
      off();
    }
  });

  it('the channel setting can turn automatic approval off on its own', async () => {
    await patchChannelSettings(r.channelId, { cancelAutoApprove: false });
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku);
    r.fake.requestCancellation(ebayOrderId);
    expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ action: 'hold' });
    expect((await orderOf(orderId)).status).toBe('ALLOCATED');
  });
});

describe('the other rows', () => {
  it('requested after a supplier order was placed: held, never cancelled automatically', async () => {
    const { orderId, ebayOrderId } = await dropshipOrder();
    await queueSupplierOrders(orderId, COMPANY);
    await getDb().update(supplierOrders).set({ status: 'PLACED' }).where(eq(supplierOrders.customerOrderId, orderId));
    r.fake.requestCancellation(ebayOrderId);
    expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ action: 'hold' });
    expect((await liveHold(orderId))[0]!.reason).toMatch(/supplier/);
    expect((await orderOf(orderId)).status).not.toBe('CANCELLED');
    expect(r.fake.callsTo('approveContractCancellation')).toHaveLength(0);
  });

  it('requested after picking: held', async () => {
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku);
    await new PickNoteService({ dir: join(dir, 'pick-notes') }).generate(orderId, COMPANY);
    r.fake.requestCancellation(ebayOrderId);
    expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ action: 'hold' });
    expect((await liveHold(orderId))[0]!.reason).toMatch(/picked/);
  });

  it('completed by eBay before shipping: cancelled, pending supplier orders cancelled, stock released', async () => {
    const { orderId, ebayOrderId } = await dropshipOrder();
    await queueSupplierOrders(orderId, COMPANY);
    const cx = r.fake.requestCancellation(ebayOrderId, { requester: 'EBAY' });
    r.fake.closeCancellation(cx.cancellationId, 'COMPLETED');
    expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ event: { kind: 'completed' }, action: 'cancel' });
    expect((await orderOf(orderId)).status).toBe('CANCELLED');
    const so = await getDb().select().from(supplierOrders).where(eq(supplierOrders.customerOrderId, orderId));
    expect(so.map((s) => s.status)).toEqual(['CANCELLED']);
  });

  it('completed after the order shipped and was invoiced: a credit note and an alert about the goods', async () => {
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku);
    const s = ship();
    await s.setOwnLabel(orderId, COMPANY, { courierName: 'DPD', trackingNumber: 'DPD1' });
    await new PickNoteService({ dir: join(dir, 'pick-notes') }).generate(orderId, COMPANY);
    await s.ship(orderId, COMPANY);
    const cx = r.fake.requestCancellation(ebayOrderId);
    r.fake.closeCancellation(cx.cancellationId, 'COMPLETED');
    expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ action: 'credit', result: 'credited' });
    const [inv] = await getDb().select().from(invoices).where(eq(invoices.orderId, orderId));
    expect(await getDb().select().from(creditNotes).where(eq(creditNotes.invoiceId, inv!.id))).toHaveLength(1);
    expect(await alertsOf(orderId, 'ebay_cancelled_after_invoice')).toHaveLength(1);
    expect((await orderOf(orderId)).status).toBe('SHIPPED');
    // Again: no second credit note.
    expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ result: 'already credited' });
    expect(await getDb().select().from(creditNotes).where(eq(creditNotes.invoiceId, inv!.id))).toHaveLength(1);
  });

  it('declined or withdrawn: the hold is lifted and the order carries on', async () => {
    const off = withEnv({ EBAY_CANCEL_AUTO_APPROVE: 'false' });
    try {
      const { sku } = await listed(5);
      const { orderId, ebayOrderId } = await bought(sku);
      const cx = r.fake.requestCancellation(ebayOrderId);
      await checkCancellation(r.channelId, ebayOrderId);
      expect(await liveHold(orderId)).toHaveLength(1);
      r.fake.closeCancellation(cx.cancellationId, 'DECLINED');
      expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ event: { kind: 'declined' }, action: 'release', result: 'released' });
      expect(await liveHold(orderId)).toHaveLength(0);
      expect((await alertsOf(orderId, 'ebay_cancellation_held'))[0]!.resolvedAt).not.toBeNull();
      expect((await orderOf(orderId)).status).toBe('ALLOCATED');
    } finally {
      off();
    }
  });
});

describe('once only', () => {
  it('the same event three times acts once; stock is released once', async () => {
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku, 2);
    r.fake.requestCancellation(ebayOrderId);
    for (let i = 0; i < 3; i++) await checkCancellation(r.channelId, ebayOrderId);
    expect(r.fake.callsTo('approveContractCancellation')).toHaveLength(1);
    expect((await notes(orderId)).filter((n) => n.includes('cancel'))).toHaveLength(1);
    const free = await getDb().select().from(stockItems).where(and(eq(stockItems.productId, (await getDb().select().from(orderLines).where(eq(orderLines.orderId, orderId)))[0]!.productId), eq(stockItems.status, 'IN_STOCK')));
    expect(free).toHaveLength(5);
  });

  it('the webhook route and the poll route reach the same result, and both arriving acts once', async () => {
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku);
    const cx = r.fake.requestCancellation(ebayOrderId);
    // Webhook: stored, processed, which queues the check; the worker runs it.
    const [row] = await getDb()
      .insert(ebayNotifications)
      .values({ companyId: COMPANY, notificationId: randomUUID(), topic: 'ORDER_CANCELLATION_ACTIVITY', payload: { metadata: { topic: 'ORDER_CANCELLATION_ACTIVITY' }, notification: { data: { cancellationActivityType: 'CANCELLATION_REQUESTED', orderCancellation: { cancellationId: cx.cancellationId, cancellationStatus: 'REQUESTED', cancellationLineItems: [{ orderId: ebayOrderId, orderLineItemId: `${ebayOrderId}-1` }] } } } } })
      .returning();
    expect(await processNotification(row!.id)).toBe('processed');
    const [ev] = await getDb().select().from(domainEvents).where(and(eq(domainEvents.eventType, 'ebay.cancellation_check_requested'), eq(domainEvents.aggregateId, orderId)));
    const p = ev!.payload as { channelId: string; ebayOrderId: string; cancellationId: string };
    // The poll sees the same order at the same moment.
    await Promise.all([checkCancellation(p.channelId, p.ebayOrderId, { cancellationId: p.cancellationId }), pollOrders(r.channelId)]);
    await pollOrders(r.channelId);
    expect(r.fake.callsTo('approveContractCancellation')).toHaveLength(1);
    expect((await orderOf(orderId)).status).toBe('CANCELLED');
  });

  it('a cancellation that arrives before its order is imported is kept and applied after import', async () => {
    const { sku } = await listed(5);
    const order = r.fake.buy(sku, 1, { orderId: `27-${r.run}-${randomUUID().slice(0, 6)}` });
    const cx = r.fake.requestCancellation(order.orderId);
    const [row] = await getDb()
      .insert(ebayNotifications)
      .values({ companyId: COMPANY, notificationId: randomUUID(), topic: 'ORDER_CANCELLATION_ACTIVITY', payload: { metadata: { topic: 'ORDER_CANCELLATION_ACTIVITY' }, notification: { data: { orderCancellation: { cancellationId: cx.cancellationId, cancellationLineItems: [{ orderId: order.orderId }] } } } } })
      .returning();
    expect(await processNotification(row!.id)).toBe('held');

    const out = await importEbayOrder(r.channelId, order.orderId);
    const orderId = (out as { orderId: string }).orderId;
    const [after] = await getDb().select().from(ebayNotifications).where(eq(ebayNotifications.id, row!.id));
    expect(after!.status).toBe('processed');
    const [ev] = await getDb().select().from(domainEvents).where(and(eq(domainEvents.eventType, 'ebay.cancellation_check_requested'), eq(domainEvents.aggregateId, orderId)));
    const p = ev!.payload as { channelId: string; ebayOrderId: string; cancellationId: string };
    await checkCancellation(p.channelId, p.ebayOrderId, { cancellationId: p.cancellationId });
    expect((await orderOf(orderId)).status).toBe('CANCELLED');
  });
});

describe('Cancellation API trouble (B26)', () => {
  for (const [name, behaviour] of [
    ['an error', { kind: 'http', status: 500 }],
    ['an unknown outcome', { kind: 'timeout' }],
  ] as const) {
    it(`${name} on approve: held with an alert, not cancelled here`, async () => {
      const { sku } = await listed(5);
      const { orderId, ebayOrderId } = await bought(sku);
      r.fake.requestCancellation(ebayOrderId);
      r.fake.inject('approveContractCancellation', behaviour);
      expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ action: 'approve', result: 'held' });
      expect((await orderOf(orderId)).status).toBe('ALLOCATED');
      expect(await allocated(orderId)).toHaveLength(1);
      expect(await liveHold(orderId)).toHaveLength(1);
      expect(await alertsOf(orderId, 'ebay_cancellation_held')).toHaveLength(1);
      // Held for a person: the next check does not try again on its own.
      await checkCancellation(r.channelId, ebayOrderId);
      expect(r.fake.callsTo('approveContractCancellation')).toHaveLength(1);
    });
  }

  it('eBay refusing the approval (a business error) holds too', async () => {
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku);
    const cx = r.fake.requestCancellation(ebayOrderId);
    r.fake.cancellations.get(cx.cancellationId)!.status = 'PENDING';
    expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ result: 'held' });
    expect((await orderOf(orderId)).status).toBe('ALLOCATED');
  });

  it('paused: held, nothing sent', async () => {
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku);
    r.fake.requestCancellation(ebayOrderId);
    await setPaused(r.channelId, true);
    expect(await checkCancellation(r.channelId, ebayOrderId)).toMatchObject({ result: 'held' });
    expect(r.fake.callsTo('approveContractCancellation')).toHaveLength(0);
    expect((await orderOf(orderId)).status).toBe('ALLOCATED');
  });
});

describe('stock and reminders', () => {
  it('released stock reaches eBay on the next reconcile, not before', async () => {
    const { sku, productId } = await listed(5);
    const { ebayOrderId } = await bought(sku, 2);
    // The allocation's stock.level_changed push, as the worker runs it.
    await handleStockLevelChanged({ productIds: [productId] });
    expect(r.fake.quantityOf(sku)).toBe(3);
    r.fake.requestCancellation(ebayOrderId);
    await checkCancellation(r.channelId, ebayOrderId);
    expect(r.fake.quantityOf(sku)).toBe(3);
    await reconcile(r.channelId);
    expect(r.fake.quantityOf(sku)).toBe(5);
  });

  it('the 24-hour reminder fires once', async () => {
    const off = withEnv({ EBAY_CANCEL_AUTO_APPROVE: 'false' });
    try {
      const { sku } = await listed(5);
      const { orderId, ebayOrderId } = await bought(sku);
      r.fake.requestCancellation(ebayOrderId);
      vi.useFakeTimers({ toFake: ['Date'] });
      const t0 = new Date();
      vi.setSystemTime(t0);
      await checkCancellation(r.channelId, ebayOrderId);
      vi.setSystemTime(new Date(t0.getTime() + 23 * 3600_000));
      await runCancellationReminders();
      expect(await alertsOf(orderId, 'ebay_cancellation_reminder')).toHaveLength(0);
      vi.setSystemTime(new Date(t0.getTime() + 25 * 3600_000));
      await runCancellationReminders();
      vi.setSystemTime(new Date(t0.getTime() + 26 * 3600_000));
      await runCancellationReminders();
      const rem = await alertsOf(orderId, 'ebay_cancellation_reminder');
      expect(rem).toHaveLength(1);
      expect(rem[0]!.count).toBe(2);
    } finally {
      off();
    }
  });
});

describe('Cancel on eBay', () => {
  it('creates a seller cancellation and cancels here; refused once shipped', async () => {
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku);
    expect(await cancelOnEbay(orderId, 'OUT_OF_STOCK')).toEqual({ status: 'cancelled' });
    expect(r.fake.callsTo('createOrderCancellation')).toHaveLength(1);
    expect((await orderOf(orderId)).status).toBe('CANCELLED');
    expect(await allocated(orderId)).toHaveLength(0);
    expect(await cancelOnEbay(orderId, 'OUT_OF_STOCK')).toMatchObject({ status: 'refused' });
    void ebayOrderId;
  });

  it('a failure holds the order and alerts', async () => {
    const { sku } = await listed(5);
    const { orderId } = await bought(sku);
    r.fake.inject('createOrderCancellation', { kind: 'http', status: 500 });
    expect(await cancelOnEbay(orderId, 'BUYER_REQUESTED')).toMatchObject({ status: 'held' });
    expect((await orderOf(orderId)).status).toBe('ALLOCATED');
    expect(await alertsOf(orderId, 'ebay_cancellation_held')).toHaveLength(1);
  });
});

describe('bug-fix pass', () => {
  it('an old declined request does not lift a later hold', async () => {
    const off = withEnv({ EBAY_CANCEL_AUTO_APPROVE: 'false' });
    try {
      const { sku } = await listed(5);
      const { orderId, ebayOrderId } = await bought(sku);
      const cx = r.fake.requestCancellation(ebayOrderId);
      await checkCancellation(r.channelId, ebayOrderId);
      r.fake.closeCancellation(cx.cancellationId, 'DECLINED');
      await checkCancellation(r.channelId, ebayOrderId);
      expect(await liveHold(orderId)).toHaveLength(0);
      // Later, Cancel on eBay fails and holds the order; the order changes on eBay and the poll sees it.
      r.fake.inject('createOrderCancellation', { kind: 'http', status: 500 });
      expect(await cancelOnEbay(orderId, 'OUT_OF_STOCK')).toMatchObject({ status: 'held' });
      await checkCancellation(r.channelId, ebayOrderId);
      expect(await liveHold(orderId)).toHaveLength(1);
    } finally {
      off();
    }
  });

  it('a cancellation check that fails does not stop the order poll', async () => {
    const { sku } = await listed(5);
    const first = await bought(sku);
    r.fake.requestCancellation(first.ebayOrderId);
    const spy = vi.spyOn(OrderService.prototype, 'changeStatus').mockRejectedValueOnce(new Error('database went away'));
    const second = r.fake.buy(sku, 1, { orderId: `27-${r.run}-${randomUUID().slice(0, 6)}` });
    try {
      const res = await pollOrders(r.channelId);
      expect(res.imported).toBe(1);
    } finally {
      spy.mockRestore();
    }
    const [link] = await getDb().select().from(ebayOrderLinks).where(eq(ebayOrderLinks.ebayOrderId, second.orderId));
    expect(link).toBeDefined();
    expect(await alertsOf(first.orderId, 'ebay_cancellation_check_failed')).toHaveLength(1);
    // The next look at the order tries again, and this time it works.
    await pollOrders(r.channelId);
    expect((await orderOf(first.orderId)).status).toBe('CANCELLED');
  });

  it('a completed cancellation whose first apply failed is applied on the next poll', async () => {
    const { sku } = await listed(5);
    const { orderId, ebayOrderId } = await bought(sku);
    const cx = r.fake.requestCancellation(ebayOrderId);
    r.fake.closeCancellation(cx.cancellationId, 'COMPLETED');
    const spy = vi.spyOn(OrderService.prototype, 'changeStatus').mockRejectedValueOnce(new Error('database went away'));
    try {
      await pollOrders(r.channelId);
    } finally {
      spy.mockRestore();
    }
    expect((await orderOf(orderId)).status).toBe('ALLOCATED');
    await pollOrders(r.channelId);
    expect((await orderOf(orderId)).status).toBe('CANCELLED');
  });
});
