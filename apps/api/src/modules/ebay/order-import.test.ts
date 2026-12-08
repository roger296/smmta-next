/**
 * Section 7 against the test database and the fake eBay: order import by
 * webhook and poll, the SKU map, allocation, supplier orders, holds, errors,
 * customers and the switch.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import {
  customerOrders,
  customers,
  domainEvents,
  ebayAlerts,
  ebayListingItems,
  ebayListings,
  ebayOrderErrors,
  ebayOrderLinks,
  emailContacts,
  orderHolds,
  orderLines,
  orderNotes,
  stockItems,
  supplierOrders,
  supplierProducts,
  suppliers,
} from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import type { EbayOrder } from '../../integrations/ebay/index.js';
import { AttributionService } from '../email/services/attribution.service.js';
import { labelWantedFor } from '../shipping/label-trigger.js';
import { queueSupplierOrders } from '../suppliers/supplier-order-routing.js';
import { getVariantAvailabilityBatch } from '../storefront/availability.js';
import { OrderService } from '../orders/order.service.js';
import { DropshipSupplierService } from '../suppliers/supplier-dropship.service.js';
import { importEbayOrder, importWithAttempts, pollOrders, retryImport } from './order-import.service.js';
import { processNotification } from './inbox.js';
import './order-notifications.js';
import { loadEbayChannel } from './ebay-channels.js';
import { makeListingRig, withEnv, type ListingRig } from './testing.js';

const COMPANY = getSingletonCompanyId();
const fixture = (): EbayOrder => JSON.parse(readFileSync(resolve(process.cwd(), 'test/fixtures/ebay/order-basic.json'), 'utf8'));

let r: ListingRig;
let restore: () => void;
const madeOrders: string[] = [];
const madeSuppliers: string[] = [];

beforeEach(async () => {
  r = await makeListingRig();
  restore = withEnv({ EBAY_ORDER_IMPORT_ENABLED: 'true' });
});

afterEach(async () => {
  vi.useRealTimers();
  restore();
  const db = getDb();
  const links = await db.select().from(ebayOrderLinks).where(eq(ebayOrderLinks.channelId, r.channelId));
  const orderIds = [...new Set([...links.map((l) => l.orderId), ...madeOrders.splice(0)])];
  if (orderIds.length) {
    await db.delete(ebayOrderLinks).where(inArray(ebayOrderLinks.orderId, orderIds));
    await db.delete(supplierOrders).where(inArray(supplierOrders.customerOrderId, orderIds));
    await db.delete(orderHolds).where(inArray(orderHolds.orderId, orderIds));
    await db.delete(orderNotes).where(inArray(orderNotes.orderId, orderIds));
    await db.update(stockItems).set({ status: 'IN_STOCK', salesOrderId: null }).where(inArray(stockItems.salesOrderId, orderIds));
    await db.delete(orderLines).where(inArray(orderLines.orderId, orderIds));
    await db.delete(customerOrders).where(inArray(customerOrders.id, orderIds));
  }
  await db.delete(ebayOrderErrors).where(eq(ebayOrderErrors.channelId, r.channelId));
  await db.delete(ebayListingItems).where(eq(ebayListingItems.channelId, r.channelId));
  await db.delete(ebayListings).where(eq(ebayListings.channelId, r.channelId));
  for (const s of madeSuppliers.splice(0)) {
    await db.delete(supplierProducts).where(eq(supplierProducts.supplierId, s));
    await db.delete(suppliers).where(eq(suppliers.id, s));
  }
  await r.cleanupListing();
});

/** Puts a product on the SKU map (as a live listing would). */
async function onEbay(productId: string, sku: string) {
  const db = getDb();
  const [l] = await db.insert(ebayListings).values({ companyId: COMPANY, channelId: r.channelId, kind: 'single', productId, status: 'active', ebayListingId: `11${Math.floor(Math.random() * 1e9)}` }).returning();
  await db.insert(ebayListingItems).values({ listingId: l!.id, channelId: r.channelId, productId, sku, offerId: `of-${sku}`, lastPushedQty: 5, lastPushedPrice: '19.99', currency: 'GBP', state: 'active' });
}

function ebayOrder(lines: Array<{ sku: string; qty: number; price: string; lineItemId?: string }>, over: Partial<EbayOrder> = {}): EbayOrder {
  const o = fixture();
  o.orderId = `27-${randomUUID().slice(0, 8)}-${randomUUID().slice(0, 5)}`;
  o.buyer!.username = `buyer_${randomUUID().slice(0, 6)}`;
  o.lastModifiedDate = new Date().toISOString();
  o.lineItems = lines.map((l, i) => ({
    ...fixture().lineItems[0]!,
    lineItemId: l.lineItemId ?? `${o.orderId}-${i + 1}`,
    sku: l.sku,
    quantity: l.qty,
    lineItemCost: { value: (Number(l.price) * l.qty).toFixed(2), currency: 'GBP' },
  }));
  return { ...o, ...over };
}

async function dropshipSupplier(productId: string, stock = 40) {
  const db = getDb();
  const [s] = await db
    .insert(suppliers)
    .values({ companyId: COMPANY, name: `DS ${r.run}`, slug: `ds-${r.run}-${randomUUID().slice(0, 4)}`, connectorKind: 'STUB', apiBaseUrl: 'https://stub.invalid/', apiKeyEnc: new DropshipSupplierService().encryptApiKey('k'), isDropshipActive: true, stockBuffer: 0 })
    .returning();
  madeSuppliers.push(s!.id);
  await db.insert(supplierProducts).values({ companyId: COMPANY, productId, supplierId: s!.id, supplierSku: `S-${productId.slice(0, 6)}`, costGbp: '5.00', lastKnownStock: stock, lastPolledAt: new Date() });
  return s!.id;
}

async function orderRow(orderId: string) {
  const [o] = await getDb().select().from(customerOrders).where(eq(customerOrders.id, orderId));
  const lines = await getDb().select().from(orderLines).where(eq(orderLines.orderId, orderId));
  return { o: o!, lines };
}

describe('done when: a purchase in the fake becomes an allocated order with its supplier order, exactly once', () => {
  it('a mixed order: warehouse line allocated, drop-ship line routed to its supplier', async () => {
    const wh = await r.product({ stock: 5 });
    const ds = await r.product({ stock: 0 });
    const supplierId = await dropshipSupplier(ds);
    await onEbay(wh, `WH-${r.run}`);
    await onEbay(ds, `DS-${r.run}`);
    const order = ebayOrder([{ sku: `WH-${r.run}`, qty: 2, price: '19.99' }, { sku: `DS-${r.run}`, qty: 1, price: '12.00' }]);
    r.fake.addOrder(order);
    const out = await importEbayOrder(r.channelId, order.orderId);
    expect(out.status).toBe('imported');
    const orderId = (out as { orderId: string }).orderId;
    const { o, lines } = await orderRow(orderId);
    expect(o).toMatchObject({ sourceChannel: 'EBAY', thirdPartyOrderId: order.orderId, salesChannelId: r.channelId, status: 'ALLOCATED', currencyCode: 'GBP' });
    expect(lines.find((l) => l.productId === wh)).toMatchObject({ fulfilmentSource: 'WAREHOUSE', thirdPartyProductId: `${order.orderId}-1` });
    expect(lines.find((l) => l.productId === ds)).toMatchObject({ fulfilmentSource: 'SUPPLIER', supplierId });
    // VAT-inclusive prices, VAT inside them; grand total is what the buyer paid.
    expect(o.grandTotal).toBe('55.93');
    expect(Number(o.taxTotal)).toBeCloseTo(9.32, 2);
    const allocated = await getDb().select().from(stockItems).where(and(eq(stockItems.salesOrderId, orderId), eq(stockItems.status, 'ALLOCATED')));
    expect(allocated).toHaveLength(2);
    // order.paid with source ebay raises the supplier order through the existing handler.
    const [paid] = await getDb().select().from(domainEvents).where(and(eq(domainEvents.eventType, 'order.paid'), eq(domainEvents.aggregateId, orderId)));
    expect(paid!.payload).toMatchObject({ source: 'ebay' });
    await queueSupplierOrders(orderId, COMPANY);
    const so = await getDb().select().from(supplierOrders).where(eq(supplierOrders.customerOrderId, orderId));
    expect(so.map((x) => x.supplierId)).toEqual([supplierId]);
    // The link records each line's eBay line item id and the dispatch-by date.
    const [link] = await getDb().select().from(ebayOrderLinks).where(eq(ebayOrderLinks.orderId, orderId));
    expect(link!.lineItems.map((l) => l.lineItemId).sort()).toEqual([`${order.orderId}-1`, `${order.orderId}-2`]);
    expect(link!.shipBy?.toISOString()).toBe('2026-12-08T23:59:59.000Z');
    // And again: nothing new.
    expect(await importEbayOrder(r.channelId, order.orderId)).toEqual({ status: 'duplicate', orderId });
    expect(await getDb().select().from(customerOrders).where(eq(customerOrders.thirdPartyOrderId, order.orderId))).toHaveLength(1);
  });
});

describe('one order, two routes', () => {
  it('the same order by webhook and by poll, in either order and at the same moment, creates one order', async () => {
    const p = await r.product({ stock: 20 });
    await onEbay(p, `ONE-${r.run}`);
    const a = ebayOrder([{ sku: `ONE-${r.run}`, qty: 1, price: '10.00' }]);
    const b = ebayOrder([{ sku: `ONE-${r.run}`, qty: 1, price: '10.00' }]);
    const c = ebayOrder([{ sku: `ONE-${r.run}`, qty: 1, price: '10.00' }]);
    for (const o of [a, b, c]) r.fake.addOrder(o);
    // Webhook first, then poll.
    await importWithAttempts(r.channelId, a.orderId);
    await pollOrders(r.channelId);
    // Both at once.
    await Promise.all([importWithAttempts(r.channelId, c.orderId), pollOrders(r.channelId), importWithAttempts(r.channelId, c.orderId)]);
    for (const o of [a, b, c]) {
      expect(await getDb().select().from(customerOrders).where(eq(customerOrders.thirdPartyOrderId, o.orderId)), o.orderId).toHaveLength(1);
    }
  });

  it('ORDER_CONFIRMATION queues the import, which then imports once', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `WEB-${r.run}`);
    const o = ebayOrder([{ sku: `WEB-${r.run}`, qty: 1, price: '10.00' }]);
    r.fake.addOrder(o);
    const db = getDb();
    const [row] = await db.execute(sql`INSERT INTO ebay_notifications (company_id, notification_id, topic, payload) VALUES (${COMPANY}, ${randomUUID()}, 'ORDER_CONFIRMATION', ${JSON.stringify({ metadata: { topic: 'ORDER_CONFIRMATION' }, notification: { data: { order: { orderId: o.orderId } } } })}::jsonb) RETURNING id`).then((x) => x.rows as Array<{ id: string }>);
    expect(await processNotification(row!.id)).toBe('processed');
    const [ev] = await db.select().from(domainEvents).where(and(eq(domainEvents.eventType, 'ebay.order_import_requested'), sql`${domainEvents.payload}->>'ebayOrderId' = ${o.orderId}`));
    expect(ev).toBeDefined();
    const payload = ev!.payload as { channelId: string; ebayOrderId: string };
    await importWithAttempts(payload.channelId, payload.ebayOrderId, { rethrow: true });
    expect(await db.select().from(customerOrders).where(eq(customerOrders.thirdPartyOrderId, o.orderId))).toHaveLength(1);
  });
});

describe('errors', () => {
  it('an unknown SKU makes an error row and no order; adding the listing item and Retry imports it', async () => {
    const p = await r.product({ stock: 5 });
    const o = ebayOrder([{ sku: `LATE-${r.run}`, qty: 1, price: '10.00' }]);
    r.fake.addOrder(o);
    for (let i = 1; i <= 3; i++) {
      const out = await importWithAttempts(r.channelId, o.orderId);
      expect(out).toMatchObject({ status: 'failed', attempts: i });
    }
    const [err] = await getDb().select().from(ebayOrderErrors).where(and(eq(ebayOrderErrors.ebayOrderId, o.orderId), isNull(ebayOrderErrors.resolvedAt)));
    expect(err).toMatchObject({ attempts: 3, reason: expect.stringContaining(`LATE-${r.run}`) });
    expect(await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `order_import_failed:${o.orderId}`))).toHaveLength(1);
    expect(await getDb().select().from(customerOrders).where(eq(customerOrders.thirdPartyOrderId, o.orderId))).toHaveLength(0);
    await onEbay(p, `LATE-${r.run}`);
    expect((await retryImport(err!.id)).status).toBe('imported');
    const [after] = await getDb().select().from(ebayOrderErrors).where(eq(ebayOrderErrors.id, err!.id));
    expect(after!.resolvedAt).not.toBeNull();
  });

  it('the job rethrows until the third attempt, then stops', async () => {
    const o = ebayOrder([{ sku: `NOPE-${r.run}`, qty: 1, price: '10.00' }]);
    r.fake.addOrder(o);
    await expect(importWithAttempts(r.channelId, o.orderId, { rethrow: true })).rejects.toThrow(/Unknown eBay SKU/);
    await expect(importWithAttempts(r.channelId, o.orderId, { rethrow: true })).rejects.toThrow();
    await expect(importWithAttempts(r.channelId, o.orderId, { rethrow: true })).resolves.toMatchObject({ status: 'failed', attempts: 3 });
  });

  it('when the stock has gone the order is still imported, held, and an alert is raised', async () => {
    const p = await r.product({ stock: 0 });
    await onEbay(p, `GONE-${r.run}`);
    const o = ebayOrder([{ sku: `GONE-${r.run}`, qty: 2, price: '10.00' }]);
    r.fake.addOrder(o);
    const out = await importEbayOrder(r.channelId, o.orderId);
    expect(out).toMatchObject({ status: 'imported', held: true });
    const orderId = (out as { orderId: string }).orderId;
    const holds = await getDb().select().from(orderHolds).where(and(eq(orderHolds.orderId, orderId), isNull(orderHolds.releasedAt)));
    expect(holds).toHaveLength(1);
    expect(holds[0]!.reason).toMatch(/Stock has gone/);
    expect(await getDb().select().from(ebayAlerts).where(eq(ebayAlerts.causeKey, `order_stock_gone:${o.orderId}`))).toHaveLength(1);
  });
});

describe('stock and channels', () => {
  it('warehouse lines are allocated, shop availability falls, and the eBay push is asked for', async () => {
    const p = await r.product({ stock: 3 });
    await onEbay(p, `AV-${r.run}`);
    const before = (await getVariantAvailabilityBatch(COMPANY, [p])).get(p)!.warehouseFreeStock;
    const o = ebayOrder([{ sku: `AV-${r.run}`, qty: 2, price: '10.00' }]);
    r.fake.addOrder(o);
    await importEbayOrder(r.channelId, o.orderId);
    expect((await getVariantAvailabilityBatch(COMPANY, [p])).get(p)!.warehouseFreeStock).toBe(before - 2);
    const ev = await getDb().select().from(domainEvents).where(and(eq(domainEvents.eventType, 'stock.level_changed'), sql`${domainEvents.payload}->'productIds' ? ${p}`));
    expect(ev.length).toBeGreaterThanOrEqual(1);
  });

  it('no label is bought on order.paid for an eBay order; the allocation rule is unchanged', () => {
    expect(labelWantedFor('order.paid', 'ebay', true)).toBe(false);
    expect(labelWantedFor('order.paid', 'storefront', false)).toBe(true);
    expect(labelWantedFor('order.allocated', 'EBAY', true)).toBe(true);
    expect(labelWantedFor('order.allocated', 'EBAY', false)).toBe(false);
  });

  it('an overseas order is imported with a note', async () => {
    const p = await r.product({ stock: 3 });
    await onEbay(p, `OS-${r.run}`);
    const o = ebayOrder([{ sku: `OS-${r.run}`, qty: 1, price: '10.00' }]);
    o.fulfillmentStartInstructions![0]!.shippingStep!.shipTo!.contactAddress!.countryCode = 'DE';
    r.fake.addOrder(o);
    const out = (await importEbayOrder(r.channelId, o.orderId)) as { orderId: string };
    const notes = await getDb().select().from(orderNotes).where(eq(orderNotes.orderId, out.orderId));
    expect(notes.map((n) => n.note).join(' ')).toMatch(/outside GB \(DE\)/);
  });
});

describe('customers', () => {
  it('the buyer gets no email contact and no marketing; a storefront order still does', async () => {
    const p = await r.product({ stock: 3 });
    await onEbay(p, `EM-${r.run}`);
    const o = ebayOrder([{ sku: `EM-${r.run}`, qty: 1, price: '10.00' }]);
    const alias = `ebay-${randomUUID().slice(0, 8)}@members.ebay.example.com`;
    o.fulfillmentStartInstructions![0]!.shippingStep!.shipTo!.email = alias;
    r.fake.addOrder(o);
    const out = (await importEbayOrder(r.channelId, o.orderId)) as { orderId: string };
    const res = await new AttributionService().processOrder(out.orderId);
    expect(res.status).toBe('no_contact');
    expect(await getDb().select().from(emailContacts).where(eq(emailContacts.email, alias))).toHaveLength(0);
    // A storefront (manual) order for a customer with an email still becomes a contact.
    const email = `shop-${randomUUID().slice(0, 8)}@example.com`;
    const [c] = await getDb().insert(customers).values({ companyId: COMPANY, name: 'Shop buyer', email }).returning();
    const made = await new OrderService().create(COMPANY, { customerId: c!.id, currencyCode: 'GBP', deliveryCharge: 0, orderDate: '2026-12-07', taxInclusive: false, vatTreatment: 'STANDARD_VAT_20', sourceChannel: 'MANUAL', lines: [{ productId: p, quantity: 1, pricePerUnit: 10, taxRate: 20 }] });
    madeOrders.push(made!.id);
    expect((await new AttributionService().processOrder(made!.id)).status).not.toBe('no_contact');
    expect(await getDb().select().from(emailContacts).where(eq(emailContacts.email, email))).toHaveLength(1);
  });

  it('a repeat buyer matches by username even with a different alias email', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `RB-${r.run}`);
    const first = ebayOrder([{ sku: `RB-${r.run}`, qty: 1, price: '10.00' }]);
    const second = ebayOrder([{ sku: `RB-${r.run}`, qty: 1, price: '10.00' }]);
    second.buyer!.username = first.buyer!.username;
    first.fulfillmentStartInstructions![0]!.shippingStep!.shipTo!.email = `a-${randomUUID().slice(0, 6)}@members.ebay.example.com`;
    second.fulfillmentStartInstructions![0]!.shippingStep!.shipTo!.email = `b-${randomUUID().slice(0, 6)}@members.ebay.example.com`;
    r.fake.addOrder(first);
    r.fake.addOrder(second);
    const a = (await importEbayOrder(r.channelId, first.orderId)) as { orderId: string };
    const b = (await importEbayOrder(r.channelId, second.orderId)) as { orderId: string };
    const [oa] = await getDb().select().from(customerOrders).where(eq(customerOrders.id, a.orderId));
    const [ob] = await getDb().select().from(customerOrders).where(eq(customerOrders.id, b.orderId));
    expect(ob!.customerId).toBe(oa!.customerId);
    const [cust] = await getDb().select().from(customers).where(eq(customers.id, oa!.customerId));
    expect(cust!.marketplaceUsernames).toEqual([{ marketplace: 'ebay', username: first.buyer!.username }]);
  });
});

describe('the poll', () => {
  it('reads from the watermark less the overlap, ignores unpaid orders, and advances only after a clean run', async () => {
    const p = await r.product({ stock: 10 });
    await onEbay(p, `PL-${r.run}`);
    const paid = ebayOrder([{ sku: `PL-${r.run}`, qty: 1, price: '10.00' }]);
    const unpaid = ebayOrder([{ sku: `PL-${r.run}`, qty: 1, price: '10.00' }], { orderPaymentStatus: 'PENDING' });
    r.fake.addOrder(paid);
    r.fake.addOrder(unpaid);
    const t1 = new Date(Date.now() + 60_000);
    const out = await pollOrders(r.channelId, t1);
    expect(out).toMatchObject({ imported: 1, skipped: 1 });
    expect(await getDb().select().from(customerOrders).where(eq(customerOrders.thirdPartyOrderId, unpaid.orderId))).toHaveLength(0);
    const ch = await loadEbayChannel(r.channelId);
    expect(ch.channel.config?.orderPollWatermark).toBe(t1.toISOString());
    // The next poll asks from 30 minutes before the watermark.
    r.fake.resetCalls();
    const t2 = new Date(t1.getTime() + 5 * 60_000);
    await pollOrders(r.channelId, t2);
    const asked = r.fake.callsTo('getOrders')[0]!.args[0] as { modifiedSince: string };
    expect(asked.modifiedSince).toBe(new Date(t1.getTime() - 30 * 60_000).toISOString());
    // A failed run leaves the watermark alone.
    r.fake.inject('getOrders', { kind: 'http', status: 500 });
    await expect(pollOrders(r.channelId, new Date(t2.getTime() + 5 * 60_000))).rejects.toThrow();
    expect((await loadEbayChannel(r.channelId)).channel.config?.orderPollWatermark).toBe(t2.toISOString());
  });
});

describe('the switch', () => {
  it('with EBAY_ORDER_IMPORT_ENABLED=false nothing is imported', async () => {
    restore();
    restore = withEnv({ EBAY_ORDER_IMPORT_ENABLED: 'false' });
    const p = await r.product({ stock: 3 });
    await onEbay(p, `OFF-${r.run}`);
    const o = ebayOrder([{ sku: `OFF-${r.run}`, qty: 1, price: '10.00' }]);
    r.fake.addOrder(o);
    expect((await importEbayOrder(r.channelId, o.orderId)).status).toBe('refused');
    expect((await pollOrders(r.channelId)).refused).toMatch(/EBAY_ORDER_IMPORT_ENABLED/);
    expect(await getDb().select().from(customerOrders).where(eq(customerOrders.thirdPartyOrderId, o.orderId))).toHaveLength(0);
    expect(r.fake.calls).toHaveLength(0);
  });
});

describe('gross pricing in OrderService.create (opt-in)', () => {
  it('stores VAT inside the price; without the option the old maths is unchanged', async () => {
    const p = await r.product({ stock: 1 });
    const [c] = await getDb().insert(customers).values({ companyId: COMPANY, name: 'Gross test' }).returning();
    const input = { customerId: c!.id, currencyCode: 'GBP', deliveryCharge: 6, orderDate: '2026-12-07', taxInclusive: true, vatTreatment: 'STANDARD_VAT_20' as const, sourceChannel: 'MANUAL' as const, lines: [{ productId: p, quantity: 2, pricePerUnit: 12, taxRate: 20 }] };
    const gross = await new OrderService().create(COMPANY, input, { grossPricing: { deliveryTaxRate: 20 } });
    const net = await new OrderService().create(COMPANY, input);
    madeOrders.push(gross!.id, net!.id);
    expect([gross!.orderTotal, gross!.taxTotal, gross!.grandTotal]).toEqual(['24.00', '5.00', '30.00']);
    expect([net!.orderTotal, net!.taxTotal, net!.grandTotal]).toEqual(['24.00', '4.80', '34.80']);
  });
});

describe('totals', () => {
  it('when rounding a promotion makes our total differ from what the buyer paid, the order says so', async () => {
    const p = await r.product({ stock: 5 });
    await onEbay(p, `RND-${r.run}`);
    const o = ebayOrder([{ sku: `RND-${r.run}`, qty: 3, price: '19.99' }]);
    o.lineItems[0]!.discountedLineItemCost = { value: '50.00', currency: 'GBP' };
    o.pricingSummary = { ...o.pricingSummary, total: { value: '53.95', currency: 'GBP' }, deliveryCost: { value: '3.95', currency: 'GBP' } };
    r.fake.addOrder(o);
    const out = (await importEbayOrder(r.channelId, o.orderId)) as { orderId: string };
    const notes = await getDb().select().from(orderNotes).where(eq(orderNotes.orderId, out.orderId));
    expect(notes.map((n) => n.note).join(' ')).toMatch(/eBay charged the buyer £53\.95; this order totals £53\.96/);
  });
});
