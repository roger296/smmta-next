/**
 * The whole eBay integration end to end against the fake eBay (runbook
 * section 11, item 1). Run by `scripts/ebay/e2e-fake.ts` against a freshly
 * migrated database, and by `e2e.test.ts`. Each step checks its result and
 * throws on the first that is wrong; nothing leaves the process.
 *
 *  1 connect · 2 set up notifications · 3 delivery costs · 4 map a category ·
 *  5 include one category in scope · 6 evaluate and publish (one single, one
 *  variation listing) · 7 a storefront sale lowers the eBay quantity · 8 an
 *  eBay order by webhook, allocated, with a supplier order for its drop-ship
 *  line · 9 dispatch puts tracking on eBay · 10 a second order is cancelled by
 *  its buyer and its stock released · 11 the hourly reconcile raises the
 *  quantity · 12 the nightly check finds no differences · 13 Pause stops every
 *  outbound call while an order still imports.
 */
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import {
  categories,
  channelDeliveryCosts,
  channelListingRules,
  channelListingScopes,
  customerOrders,
  ebayCategoryMap,
  ebayListingItems,
  ebayListings,
  ebayNotifications,
  ebayOrderLinks,
  orderLines,
  productGroups,
  products,
  stockItems,
  supplierAddresses,
  supplierOrders,
  supplierProducts,
  suppliers,
  warehouses,
} from '../../db/schema/index.js';
import type { EbayOrder } from '../../integrations/ebay/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { ReservationService } from '../storefront/reservation.service.js';
import { queueSupplierOrders } from '../suppliers/supplier-order-routing.js';
import { DropshipSupplierService } from '../suppliers/supplier-dropship.service.js';
import { PickNoteService } from '../shipping/pick-note.service.js';
import { ShipOrderService } from '../shipping/ship-order.service.js';
import { ShippingLabelService } from '../shipping/shipping-label.service.js';
import { InvoiceDocumentService } from '../orders/invoice-document.service.js';
import { ensureEbayChannel } from './bootstrap.js';
import { checkCancellation } from './cancellation.service.js';
import { CategoriesService } from './categories.service.js';
import { DeliveryCostsService, pushPolicy } from './delivery-costs.service.js';
import { loadEbayChannel, patchChannelSettings, setPaused } from './ebay-channels.js';
import { evaluateChannel } from './evaluate.service.js';
import { pushFulfilment } from './fulfilment.service.js';
import { processNotification } from './inbox.js';
import './order-notifications.js';
import { importWithAttempts, pollOrders } from './order-import.service.js';
import { publishListing } from './publish.service.js';
import { resetPublicKeyCacheForTests } from './notification-signature.js';
import { ensureLocations } from './setup.service.js';
import { driftCheck, handleStockLevelChanged, processPushes, reconcile } from './stock-sync.service.js';
import { setupNotifications } from './subscriptions.js';
import { connectAccount, installFakes, withEnv } from './testing.js';

export interface E2eStep {
  step: string;
  ok: true;
  detail: string;
}

class E2eError extends Error {
  constructor(step: string, message: string) {
    super(`e2e step "${step}" failed: ${message}`);
    this.name = 'E2eError';
  }
}

/**
 * Runs the flow. `app` is a built Fastify app (for the webhook); the flow
 * creates its own channel, products, supplier and warehouse and removes them
 * at the end unless `keep` is set.
 */
export async function runE2eFlow(app: FastifyInstance, opts: { log?: (s: E2eStep) => void; keep?: boolean } = {}): Promise<E2eStep[]> {
  const steps: E2eStep[] = [];
  const done = (step: string, detail: string) => {
    const s: E2eStep = { step, ok: true, detail };
    steps.push(s);
    opts.log?.(s);
  };
  const check = (step: string, cond: unknown, message: string) => {
    if (!cond) throw new E2eError(step, message);
  };

  const restore = withEnv({
    EBAY_LISTING_MODE: 'live',
    EBAY_STOCK_PUSH_ENABLED: 'true',
    EBAY_ORDER_IMPORT_ENABLED: 'true',
    EBAY_FULFILMENT_PUSH_ENABLED: 'true',
    EBAY_CANCEL_AUTO_APPROVE: 'true',
    EBAY_VERIFICATION_TOKEN: 'e2e_verification_token_0123456789abcdef',
    EBAY_WEBHOOK_PUBLIC_URL: 'https://admin.example.com/api/webhooks/ebay',
  });
  const db = getDb();
  const COMPANY = getSingletonCompanyId();
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), 'ebay-e2e-'));
  const made = { products: [] as string[], groupId: null as string | null, supplierId: null as string | null, warehouseId: null as string | null, categoryId: null as string | null, channelId: null as string | null, accountId: null as string | null, orders: [] as string[] };

  try {
    // ── 1. Connect ────────────────────────────────────────────────────────
    const { fake, auth } = installFakes();
    const ch0 = (await ensureEbayChannel(`ebay-e2e-${run}`, { displayName: `eBay E2E ${run}` })).id;
    made.channelId = ch0;
    made.accountId = await connectAccount(ch0, auth);
    await patchChannelSettings(ch0, { paymentPolicyId: 'pay-e2e', returnPolicyId: 'ret-e2e' });
    let ch = await loadEbayChannel(ch0);
    check('connect', ch.account?.status === 'connected', 'account not connected');
    done('connect', `channel ${ch.channel.slug} connected as ${ch.account!.displayName}`);

    // ── 2. Notifications ─────────────────────────────────────────────────
    const setup = await setupNotifications(ch);
    check('notifications', fake.subscriptions.size >= 5 && setup.destinationId, 'destination or subscriptions missing');
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const kid = `kid-e2e-${run}`;
    resetPublicKeyCacheForTests();
    fake.publicKeys.set(kid, { algorithm: 'ECDSA', digest: 'SHA1', key: publicKey.export({ type: 'spki', format: 'pem' }).toString().replace(/\n/g, '') });
    done('notifications', `destination ${setup.destinationId}, ${fake.subscriptions.size} subscriptions`);

    // ── 3. Delivery costs (warehouse band, supplier parcel) and locations ──
    const [wh] = await db.insert(warehouses).values({ companyId: COMPANY, name: `E2E warehouse ${run}`, addressLine1: '1 Dock Street', postCode: 'HU1 1AA', city: 'Hull', country: 'GB' }).returning();
    made.warehouseId = wh!.id;
    const [sup] = await db
      .insert(suppliers)
      .values({ companyId: COMPANY, name: `E2E supplier ${run}`, slug: `e2e-sup-${run}`, connectorKind: 'STUB', apiBaseUrl: 'https://stub.invalid/', apiKeyEnc: new DropshipSupplierService().encryptApiKey('k'), isDropshipActive: true, stockBuffer: 0 })
      .returning();
    made.supplierId = sup!.id;
    await db.insert(supplierAddresses).values({ supplierId: sup!.id, addressType: 'WAREHOUSE', line1: '2 Mill Lane', city: 'Leeds', postCode: 'LS1 1AA', country: 'GB' });
    const costs = new DeliveryCostsService();
    const band = await costs.saveBand(ch0, { maxWeightKg: 30, cost: '3.95' });
    const supCost = await costs.saveSupplierCost(ch0, sup!.id, '4.50');
    for (const row of [band, supCost]) await pushPolicy(row.id);
    const locs = await ensureLocations(ch0);
    check('delivery costs', locs.some((l) => l.refId === wh!.id && l.outcome !== 'skipped') && locs.some((l) => l.refId === sup!.id && l.outcome !== 'skipped'), 'locations not created');
    done('delivery costs', `band £3.95 and supplier £4.50 pushed as ${fake.fulfillmentPolicies.size} policies; ${locs.filter((l) => l.outcome !== 'skipped').length} locations`);

    // ── 4. Map a category ────────────────────────────────────────────────
    const [cat] = await db.insert(categories).values({ companyId: COMPANY, name: `E2E hoodies ${run}`, slug: `e2e-hoodies-${run}` }).returning();
    made.categoryId = cat!.id;
    // eBay's item specifics for the category, as the fake serves them.
    fake.aspects.set('155183', [
      { name: 'Brand', required: true, usage: 'REQUIRED', mode: 'FREE_TEXT', enabledForVariations: false, cardinality: 'SINGLE', values: [] },
      { name: 'Size', required: true, usage: 'REQUIRED', mode: 'SELECTION_ONLY', enabledForVariations: true, cardinality: 'SINGLE', values: ['XS', 'S', 'M', 'L', 'XL', 'XXL'] },
      { name: 'Colour', required: false, usage: 'RECOMMENDED', mode: 'FREE_TEXT', enabledForVariations: true, cardinality: 'SINGLE', values: [] },
    ]);
    const cats = new CategoriesService();
    await cats.setMapping(ch0, cat!.id, { ebayCategoryId: '155183', ebayCategoryName: 'Hoodies & Sweatshirts', sizeAspectName: 'Size' });
    const aspects = await cats.aspects(ch0, cat!.id, { refresh: true });
    check('category', aspects.some((a) => a.name === 'Brand'), 'aspects not read');
    done('category', `mapped to eBay 155183 with ${aspects.length} item specifics`);

    // ── 5. Scope: one category ───────────────────────────────────────────
    await db.insert(channelListingScopes).values({ companyId: COMPANY, channelId: ch0, level: 'category', refId: cat!.id, action: 'include' });
    done('scope', 'category included');

    // ── 6. Products, evaluate and publish ────────────────────────────────
    const [grp] = await db.insert(productGroups).values({ companyId: COMPANY, name: `E2E Heavy Hoodie ${run}`, slug: `e2e-hh-${run}`, longDescription: 'A heavy hoodie.', attributeAxes: ['size', 'colour'] }).returning();
    made.groupId = grp!.id;
    const product = async (o: { name: string; stock: number; group?: boolean; attributes?: Record<string, string> }) => {
      const [p] = await db
        .insert(products)
        .values({ companyId: COMPANY, name: o.name, stockCode: `E2E-${run}-${made.products.length + 1}`, brand: 'Gildan', ean: '5012345678900', weight: '0.500', minSellingPrice: '24.00', heroImageUrl: 'https://img.example.com/e2e.jpg', longDescription: 'A warm hoodie.', categoryId: cat!.id, groupId: o.group ? grp!.id : null, attributes: o.attributes ?? null, slug: `e2e-${run}-${made.products.length + 1}` })
        .returning();
      made.products.push(p!.id);
      if (o.stock > 0) await db.insert(stockItems).values(Array.from({ length: o.stock }, () => ({ companyId: COMPANY, productId: p!.id, warehouseId: wh!.id, status: 'IN_STOCK' as const })));
      return p!.id;
    };
    const vM = await product({ name: `E2E Heavy Hoodie M Navy ${run}`, stock: 6, group: true, attributes: { size: 'M', colour: 'Navy' } });
    const vL = await product({ name: `E2E Heavy Hoodie L Navy ${run}`, stock: 4, group: true, attributes: { size: 'L', colour: 'Navy' } });
    const ds = await product({ name: `E2E Zip Hoodie ${run}`, stock: 0, attributes: { size: 'L', colour: 'Black' } });
    await db.insert(supplierProducts).values({ companyId: COMPANY, productId: ds, supplierId: sup!.id, supplierSku: `S-E2E-${run}`, costGbp: '9.00', lastKnownStock: 40, lastPolledAt: new Date() });
    ch = await loadEbayChannel(ch0);
    const ev = await evaluateChannel(ch, { productIds: [vM, vL, ds] });
    const queued = await db.select().from(ebayListings).where(and(eq(ebayListings.channelId, ch0), eq(ebayListings.status, 'queued')));
    for (const l of queued) await publishListing(l.id);
    const listings = await db.select().from(ebayListings).where(and(eq(ebayListings.channelId, ch0), isNull(ebayListings.deletedAt)));
    const single = listings.find((l) => l.kind === 'single' && l.productId === ds);
    const group = listings.find((l) => l.kind === 'group' && l.groupId === grp!.id);
    check('publish', single?.status === 'active' && group?.status === 'active', `listings: ${JSON.stringify(listings.map((l) => [l.kind, l.status, l.notReadyReasons]))}`);
    check('publish', fake.activeListings().length === 2, `fake has ${fake.activeListings().length} active listings`);
    const items = await db.select().from(ebayListingItems).where(eq(ebayListingItems.channelId, ch0));
    const skuOf = (pid: string) => items.find((i) => i.productId === pid && i.state !== 'removed')!.sku;
    check('publish', fake.quantityOf(skuOf(vM)) === 6 && fake.quantityOf(skuOf(ds)) === 10, `quantities ${fake.quantityOf(skuOf(vM))}/${fake.quantityOf(skuOf(ds))}`);
    done('publish', `evaluated ${ev.looked}; one single (drop-ship, qty 10 capped) and one variation listing (M 6, L 4)`);

    // ── 7. A storefront sale lowers the eBay quantity ────────────────────
    const res = await new ReservationService().createReservation(COMPANY, { items: [{ productId: vM, quantity: 2 }], ttlSeconds: 900 });
    await handleStockLevelChanged({ productIds: [vM], reason: 'reservation' });
    check('storefront sale', fake.quantityOf(skuOf(vM)) === 4, `eBay shows ${fake.quantityOf(skuOf(vM))}`);
    done('storefront sale', `reservation ${res.reservationId ?? ''} → eBay M quantity 6 → 4 within the minute`);

    // ── 8. An eBay order by webhook ──────────────────────────────────────
    const buyerOrder = (lines: Array<{ sku: string; qty: number }>, id: string): EbayOrder => {
      const base = fake.buy(lines[0]!.sku, lines[0]!.qty, { orderId: id, buyer: `e2e_buyer_${run}` });
      for (const [i, l] of lines.slice(1).entries()) {
        fake.buy(l.sku, l.qty, { orderId: `${id}-tmp${i}` });
        base.lineItems.push({ ...base.lineItems[0]!, lineItemId: `${id}-${i + 2}`, sku: l.sku, quantity: l.qty });
      }
      fake.addOrder(base);
      return base;
    };
    const o1 = buyerOrder([{ sku: skuOf(vL), qty: 1 }, { sku: skuOf(ds), qty: 1 }], `27-e2e-${run}-1`);
    const body = JSON.stringify({ metadata: { topic: 'ORDER_CONFIRMATION', schemaVersion: '1.0' }, notification: { notificationId: randomUUID(), eventDate: new Date().toISOString(), publishDate: new Date().toISOString(), publishAttemptCount: 1, data: { order: { orderId: o1.orderId } } } });
    const signature = Buffer.from(JSON.stringify({ alg: 'ecdsa', kid, signature: sign('sha1', Buffer.from(body), { key: privateKey, dsaEncoding: 'der' }).toString('base64'), digest: 'SHA1' })).toString('base64');
    const hook = await app.inject({ method: 'POST', url: '/api/webhooks/ebay', headers: { 'content-type': 'application/json', 'x-ebay-signature': signature }, payload: body });
    check('order by webhook', hook.statusCode === 204 || hook.statusCode === 200, `webhook answered ${hook.statusCode}`);
    const [row] = await db.select().from(ebayNotifications).where(sql`${ebayNotifications.payload}->'notification'->'data'->'order'->>'orderId' = ${o1.orderId}`);
    const processed = await processNotification(row!.id);
    check('order by webhook', processed === 'processed', `notification ${processed}`);
    const imported = await importWithAttempts(ch0, o1.orderId, { rethrow: true });
    check('order by webhook', imported.status === 'imported', `import: ${JSON.stringify(imported)}`);
    const orderId = (imported as { orderId: string }).orderId;
    made.orders.push(orderId);
    const [ord] = await db.select().from(customerOrders).where(eq(customerOrders.id, orderId));
    await queueSupplierOrders(orderId, COMPANY);
    const sos = await db.select().from(supplierOrders).where(eq(supplierOrders.customerOrderId, orderId));
    check('order by webhook', ord!.status === 'ALLOCATED' && sos.length === 1 && sos[0]!.supplierId === sup!.id, `status ${ord!.status}, supplier orders ${sos.length}`);
    done('order by webhook', `${o1.orderId} → ${ord!.orderNumber} allocated, supplier order raised for the drop-ship line`);

    // ── 9. Dispatch puts tracking on eBay ────────────────────────────────
    const shipper = new ShipOrderService({ labels: new ShippingLabelService({ labelsDir: dir, enabled: false }), pickNotes: new PickNoteService({ dir: join(dir, 'pick') }), invoiceDocs: new InvoiceDocumentService({ dir: join(dir, 'inv') }) });
    await db.update(supplierOrders).set({ status: 'SHIPPED', shippedAt: new Date(), trackingCarrier: 'DPD', trackingNumber: '15501234567890' }).where(eq(supplierOrders.customerOrderId, orderId));
    await shipper.setOwnLabel(orderId, COMPANY, { courierName: 'Royal Mail Tracked 48', trackingNumber: 'RM 1234 5678 9GB' });
    await new PickNoteService({ dir: join(dir, 'pick') }).generate(orderId, COMPANY);
    await shipper.ship(orderId, COMPANY);
    const pushed = await pushFulfilment(orderId);
    const ff = fake.fulfillments.get(o1.orderId) ?? [];
    check('dispatch', pushed.status === 'done' && pushed.allSent && ff.length === 2, `fulfilments ${ff.length}: ${JSON.stringify(pushed)}`);
    done('dispatch', `two parcels on eBay: ${ff.map((f) => `${f.shippingCarrierCode} ${f.trackingNumber}`).join(', ')}`);

    // ── 10. A second order, cancelled by its buyer ───────────────────────
    const o2 = buyerOrder([{ sku: skuOf(vM), qty: 1 }], `27-e2e-${run}-2`);
    const imp2 = await importWithAttempts(ch0, o2.orderId, { rethrow: true });
    const order2 = (imp2 as { orderId: string }).orderId;
    made.orders.push(order2);
    const heldBefore = await db.select().from(stockItems).where(and(eq(stockItems.salesOrderId, order2), eq(stockItems.status, 'ALLOCATED')));
    fake.requestCancellation(o2.orderId);
    const cx = await checkCancellation(ch0, o2.orderId);
    const [after2] = await db.select().from(customerOrders).where(eq(customerOrders.id, order2));
    const heldAfter = await db.select().from(stockItems).where(and(eq(stockItems.salesOrderId, order2), eq(stockItems.status, 'ALLOCATED')));
    check('cancellation', cx.status === 'applied' && cx.action === 'approve' && after2!.status === 'CANCELLED' && heldBefore.length === 1 && heldAfter.length === 0, `cancellation ${JSON.stringify(cx)}, status ${after2!.status}`);
    done('cancellation', `${o2.orderId} approved on eBay, cancelled here, 1 unit released`);

    // ── 11. The hourly reconcile raises the quantity ─────────────────────
    const before = fake.quantityOf(skuOf(vM));
    const rec = await reconcile(ch0);
    const expected = 6 - 2; // two reserved by the storefront; the cancelled unit is back
    check('reconcile', fake.quantityOf(skuOf(vM)) === expected && before === expected - 1, `eBay M quantity ${before} → ${fake.quantityOf(skuOf(vM))}, expected ${expected}`);
    done('reconcile', `eBay M quantity ${before} → ${expected} (${rec.skusSent} SKUs sent)`);

    // ── 12. The nightly check finds no differences ───────────────────────
    const drift = await driftCheck(ch0);
    check('nightly check', drift.differences.length === 0, `differences: ${JSON.stringify(drift.differences)}`);
    done('nightly check', `${drift.checked} SKUs checked, no differences`);

    // ── 13. Pause ────────────────────────────────────────────────────────
    await setPaused(ch0, true);
    fake.resetCalls();
    await db.delete(stockItems).where(and(eq(stockItems.productId, vL), eq(stockItems.status, 'IN_STOCK')));
    await handleStockLevelChanged({ productIds: [vL], reason: 'write-off' });
    await processPushes(ch0);
    await reconcile(ch0);
    await evaluateChannel(await loadEbayChannel(ch0), { productIds: [vM, vL, ds] });
    for (const l of await db.select().from(ebayListings).where(and(eq(ebayListings.channelId, ch0), eq(ebayListings.status, 'queued')))) await publishListing(l.id);
    const o3 = buyerOrder([{ sku: skuOf(ds), qty: 1 }], `27-e2e-${run}-3`);
    const poll = await pollOrders(ch0);
    const [link3] = await db.select().from(ebayOrderLinks).where(eq(ebayOrderLinks.ebayOrderId, o3.orderId));
    if (link3) made.orders.push(link3.orderId);
    check('pause', fake.writeCalls().length === 0, `outbound changes while paused: ${fake.writeCalls().map((c) => c.op).join(', ')}`);
    check('pause', poll.imported >= 1 && !!link3, `order not imported while paused: ${JSON.stringify(poll)}`);
    await setPaused(ch0, false);
    done('pause', `no outbound change while paused; ${o3.orderId} still imported`);

    return steps;
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
    if (!opts.keep) await cleanup(made).catch((err) => console.error('e2e cleanup failed:', err instanceof Error ? err.message : err));
  }
}

async function cleanup(made: { products: string[]; groupId: string | null; supplierId: string | null; warehouseId: string | null; categoryId: string | null; channelId: string | null; accountId: string | null; orders: string[] }) {
  const db = getDb();
  // Every order linked to the channel (the poll in the Pause step may import more than the one it checks).
  if (made.channelId) {
    for (const l of await db.select({ orderId: ebayOrderLinks.orderId }).from(ebayOrderLinks).where(eq(ebayOrderLinks.channelId, made.channelId))) {
      if (!made.orders.includes(l.orderId)) made.orders.push(l.orderId);
    }
  }
  if (made.orders.length) {
    const ids = made.orders;
    await db.execute(sql`DELETE FROM ebay_order_links WHERE order_id = ANY(${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)})`);
    await db.delete(supplierOrders).where(inArray(supplierOrders.customerOrderId, ids));
    await db.execute(sql`DELETE FROM order_holds WHERE order_id = ANY(${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)})`);
    await db.execute(sql`DELETE FROM order_notes WHERE order_id = ANY(${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)})`);
    await db.execute(sql`DELETE FROM pick_notes WHERE order_id = ANY(${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)})`);
    await db.execute(sql`DELETE FROM invoice_lines WHERE invoice_id IN (SELECT id FROM invoices WHERE order_id = ANY(${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)}))`);
    await db.execute(sql`DELETE FROM invoices WHERE order_id = ANY(${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)})`);
    await db.update(stockItems).set({ status: 'IN_STOCK', salesOrderId: null }).where(inArray(stockItems.salesOrderId, ids));
    await db.delete(orderLines).where(inArray(orderLines.orderId, ids));
    await db.delete(customerOrders).where(inArray(customerOrders.id, ids));
  }
  if (made.channelId) {
    await db.delete(ebayListingItems).where(eq(ebayListingItems.channelId, made.channelId));
    await db.delete(ebayListings).where(eq(ebayListings.channelId, made.channelId));
    await db.delete(channelListingScopes).where(eq(channelListingScopes.channelId, made.channelId));
    await db.delete(channelListingRules).where(eq(channelListingRules.channelId, made.channelId));
    await db.delete(channelDeliveryCosts).where(eq(channelDeliveryCosts.channelId, made.channelId));
    await db.delete(ebayCategoryMap).where(eq(ebayCategoryMap.channelId, made.channelId));
  }
  if (made.products.length) {
    await db.execute(sql`DELETE FROM stock_reservations WHERE product_id = ANY(${sql.raw(`ARRAY[${made.products.map((i) => `'${i}'::uuid`).join(',')}]`)})`).catch(() => {});
    await db.delete(supplierProducts).where(inArray(supplierProducts.productId, made.products));
    await db.delete(stockItems).where(inArray(stockItems.productId, made.products));
    await db.update(products).set({ groupId: null }).where(inArray(products.id, made.products));
    await db.delete(products).where(inArray(products.id, made.products));
  }
  if (made.groupId) await db.delete(productGroups).where(eq(productGroups.id, made.groupId));
  if (made.supplierId) {
    await db.delete(supplierAddresses).where(eq(supplierAddresses.supplierId, made.supplierId));
    await db.delete(suppliers).where(eq(suppliers.id, made.supplierId));
  }
  if (made.categoryId) await db.delete(categories).where(eq(categories.id, made.categoryId));
  if (made.warehouseId) await db.delete(warehouses).where(eq(warehouses.id, made.warehouseId));
  if (made.channelId) await db.execute(sql`DELETE FROM channels WHERE id = ${made.channelId}`);
  if (made.accountId) await db.execute(sql`DELETE FROM channel_accounts WHERE id = ${made.accountId}`);
}
