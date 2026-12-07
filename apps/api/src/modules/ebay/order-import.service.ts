/**
 * eBay order import (docs/ebay/SPEC.md § Orders; decisions B10, B14, B20-B23).
 *
 * One order at a time, by eBay order id, serialised per id so the webhook and
 * the poll can both deliver it: the second finds the link and stops.
 *
 *   getOrder → map → resolve each SKU through the SKU map → match the customer
 *   (username, then email, else new) → decide each line's source with
 *   decideLineFulfilment → create the order through MarketplaceService, and in
 *   the same transaction write ebay_order_links (unique), emit order.paid
 *   with source `ebay` (supplier orders for drop-ship lines) and place any
 *   hold → allocate warehouse lines → notes for overseas or eBay-collected tax.
 *
 * A line no source can cover leaves the order held with the reason and an
 * alert. An order that cannot be imported at all (unknown SKU, no address,
 * an eBay error) gets an ebay_order_errors row; the job tries three times,
 * then alerts. Nothing is discarded.
 */
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { customerOrders, ebayListingItems, ebayOrderErrors, ebayOrderLinks, warehouses } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { emitDomainEvent, type DbTx } from '../../shared/events/emit.js';
import { getEbay, type EbayOrder } from '../../integrations/ebay/index.js';
import { MarketplaceService } from '../../integrations/marketplace/marketplace.service.js';
import { OrderHoldService } from '../orders/order-hold.service.js';
import { StockItemService } from '../products/stock-item.service.js';
import { decideLineFulfilment } from '../suppliers/pick-supplier.js';
import { raiseAlert, resolveAlert } from './alerts.js';
import { callContext, listEbayChannels, loadEbayChannel, patchChannelConfig, type EbayChannel } from './ebay-channels.js';
import { EbayOutboundRefusedError, outboundMode } from './guard.js';
import { loadProductFacts } from './listing-facts.js';
import { addOrderNote } from './order-links.js';
import { mapEbayOrder, vatRateFor, EbayOrderMappingError, type MappedEbayOrder } from './order-mapper.js';
import { getEbayTokens } from './token.service.js';

/** The holder key for holds this integration places. */
export const EBAY_HOLDER = 'ebay';
/** Attempts before an order that will not import raises an alert. */
export const IMPORT_ATTEMPTS = 3;
/** The poll looks back this far past its watermark. */
export const POLL_OVERLAP_MS = 30 * 60_000;

export class EbayOrderImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EbayOrderImportError';
  }
}

export type ImportOutcome =
  | { status: 'imported'; orderId: string; orderNumber: string; held: boolean }
  | { status: 'duplicate'; orderId: string }
  | { status: 'skipped'; reason: string }
  | { status: 'refused'; reason: string };

/** Hooks run for an order already imported, when it is seen again (section 9: cancellations). */
type SeenAgainHook = (ch: EbayChannel, order: EbayOrder, link: typeof ebayOrderLinks.$inferSelect) => Promise<void>;
const seenAgainHooks: SeenAgainHook[] = [];
export function onImportedOrderSeenAgain(hook: SeenAgainHook): void {
  seenAgainHooks.push(hook);
}
/** Hooks run right after an order is imported (section 9: a cancellation that arrived first). */
type ImportedHook = (ch: EbayChannel, ebayOrderId: string, orderId: string) => Promise<void>;
const importedHooks: ImportedHook[] = [];
export function onEbayOrderImported(hook: ImportedHook): void {
  importedHooks.push(hook);
}

export async function linkFor(channelId: string, ebayOrderId: string) {
  const [row] = await getDb().select().from(ebayOrderLinks).where(and(eq(ebayOrderLinks.channelId, channelId), eq(ebayOrderLinks.ebayOrderId, ebayOrderId)));
  return row;
}

export async function linkForOrder(orderId: string) {
  const [row] = await getDb().select().from(ebayOrderLinks).where(eq(ebayOrderLinks.orderId, orderId));
  return row;
}

/** eBay SKU → product, through the SKU map only. A live item wins over one removed from a listing. */
export async function productForSku(channelId: string, sku: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ productId: ebayListingItems.productId, state: ebayListingItems.state })
    .from(ebayListingItems)
    .where(and(eq(ebayListingItems.channelId, channelId), eq(ebayListingItems.sku, sku)))
    .orderBy(sql`case when ${ebayListingItems.state} = 'removed' then 1 else 0 end`, desc(ebayListingItems.updatedAt))
    .limit(1);
  return row?.productId ?? null;
}

async function defaultWarehouseOrder(): Promise<string[]> {
  const rows = await getDb().select({ id: warehouses.id, isDefault: warehouses.isDefault }).from(warehouses).where(isNull(warehouses.deletedAt));
  return rows.sort((a, b) => Number(b.isDefault) - Number(a.isDefault)).map((r) => r.id);
}

/** Pick the channel for an order: the one whose site the order was placed on. */
async function channelForOrder(fallback: EbayChannel, mapped: MappedEbayOrder): Promise<EbayChannel> {
  if (!mapped.marketplaceId || mapped.marketplaceId === fallback.profile.marketplaceId) return fallback;
  const all = await listEbayChannels();
  return all.find((c) => c.account?.id === fallback.account?.id && c.profile.marketplaceId === mapped.marketplaceId) ?? fallback;
}

/** Imports one eBay order. Throws EbayOrderImportError (or an eBay error) when it cannot. */
export async function importEbayOrder(channelId: string, ebayOrderId: string, opts: { order?: EbayOrder } = {}): Promise<ImportOutcome> {
  let ch = await loadEbayChannel(channelId);
  try {
    outboundMode('order-import', ch);
  } catch (err) {
    if (err instanceof EbayOutboundRefusedError) return { status: 'refused', reason: err.reason };
    throw err;
  }
  const db = getDb();
  // One import per eBay order id at a time; the second waits, then finds the link.
  return db.transaction(async (lockTx) => {
    await lockTx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ebay-order:${ebayOrderId}`}))`);
    const existing = await linkFor(ch.channel.id, ebayOrderId);
    if (existing) return { status: 'duplicate', orderId: existing.orderId } as const;

    const order = opts.order ?? (await getEbay(getEbayTokens()).orders.getOrder(callContext(ch), ebayOrderId));
    if (!order) throw new EbayOrderImportError(`eBay has no order ${ebayOrderId}`);
    let mapped: MappedEbayOrder;
    try {
      mapped = mapEbayOrder(order, ch.profile);
    } catch (err) {
      if (err instanceof EbayOrderMappingError) throw new EbayOrderImportError(err.message);
      throw err;
    }
    ch = await channelForOrder(ch, mapped);
    if (ch.channel.id !== channelId) {
      const other = await linkFor(ch.channel.id, ebayOrderId);
      if (other) return { status: 'duplicate', orderId: other.orderId } as const;
    }
    if (!mapped.paid) return { status: 'skipped', reason: 'not paid' } as const;
    if (mapped.cancelState === 'CANCELED') return { status: 'skipped', reason: 'cancelled on eBay before it was imported' } as const;
    if (!mapped.address.line1 || !mapped.address.postCode) throw new EbayOrderImportError('The order has no delivery address');

    // Every line through the SKU map.
    const resolved: Array<{ line: MappedEbayOrder['lines'][number]; productId: string }> = [];
    const unknown: string[] = [];
    for (const line of mapped.lines) {
      const productId = line.sku ? await productForSku(ch.channel.id, line.sku) : null;
      if (!productId) unknown.push(line.sku ?? `(no SKU, line ${line.lineItemId})`);
      else resolved.push({ line, productId });
    }
    if (unknown.length) throw new EbayOrderImportError(`Unknown eBay SKU${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);

    // VAT per line (B10), or none when eBay collected and remitted it.
    const facts = await loadProductFacts(ch.channel.id, resolved.map((r) => r.productId));
    const rate = (productId: string) =>
      mapped.taxCollectedByEbay ? 0 : vatRateFor({ categoryIds: facts.get(productId)?.categoryIds ?? [] }, { zeroRatedCategoryIds: ch.settings.zeroRatedCategoryIds, standardRatePercent: ch.profile.vat.standardRatePercent });

    // Where each line ships from. A line nothing covers is held for a person.
    const companyId = getSingletonCompanyId();
    const problems: string[] = [];
    const sources: Array<{ source: 'WAREHOUSE' | 'SUPPLIER'; supplierId: string | null }> = [];
    for (const r of resolved) {
      const d = await decideLineFulfilment(companyId, [{ productId: r.productId, qty: r.line.quantity }]);
      if (d.ok) {
        const decision = d.decisions[0]!;
        sources.push({ source: decision.source, supplierId: decision.supplierId ?? null });
      } else {
        sources.push({ source: 'WAREHOUSE', supplierId: null });
        problems.push(
          d.reason.error === 'insufficient_stock'
            ? `${r.line.sku}: ${r.line.quantity} ordered, only ${d.reason.available} available anywhere`
            : `${r.line.sku}: the warehouse holds part of the ${r.line.quantity} ordered and a line cannot be split between warehouse and supplier`,
        );
      }
    }

    const rates = resolved.map((r) => rate(r.productId));
    const deliveryTaxRate = rates.some((x) => x > 0) ? ch.profile.vat.standardRatePercent : 0;
    const created = await new MarketplaceService().importResolvedOrder(
      companyId,
      {
        thirdPartyOrderId: mapped.ebayOrderId,
        sourceChannel: 'EBAY',
        customer: { name: mapped.name, email: mapped.email ?? undefined, phone: mapped.phone ?? undefined, marketplace: 'ebay', marketplaceUsername: mapped.buyerUsername ?? undefined },
        deliveryAddress: mapped.address,
        orderDate: mapped.orderDate,
        currencyCode: mapped.currency,
        deliveryCharge: mapped.deliveryCharge,
        taxInclusive: true,
        vatTreatment: mapped.taxCollectedByEbay ? ch.profile.vat.collectedByMarketplaceTreatment : ch.profile.vat.standardTreatment,
        paymentMethod: 'eBay',
        customerOrderNumber: mapped.ebayOrderId,
        lines: resolved.map((r, i) => ({
          productId: r.productId,
          quantity: r.line.quantity,
          pricePerUnit: r.line.unitGross,
          taxRate: rates[i]!,
          fulfilmentSource: sources[i]!.source,
          supplierId: sources[i]!.supplierId,
          thirdPartyProductId: r.line.lineItemId,
        })),
      },
      {
        grossPricing: { deliveryTaxRate },
        extra: { salesChannelId: ch.channel.id },
        inTransaction: async (tx: DbTx, o, lines) => {
          await tx.insert(ebayOrderLinks).values({
            companyId,
            orderId: o.id,
            channelId: ch.channel.id,
            ebayOrderId: mapped.ebayOrderId,
            lineItems: resolved.map((r, i) => ({ orderLineId: lines[i]!.id, productId: r.productId, lineItemId: r.line.lineItemId, sku: r.line.sku!, quantity: r.line.quantity })),
            buyerUsername: mapped.buyerUsername,
            shipBy: mapped.shipBy,
            currency: mapped.currency,
            taxCollectedByEbay: mapped.taxCollectedByEbay,
            overseas: mapped.overseas,
            cancelState: mapped.cancelState,
            lastModifiedOnEbay: mapped.lastModified,
          });
          // eBay lowered its own quantity for this sale, so what it shows is no
          // longer what we last sent; and a push of ours may have landed in
          // between and undone that. Unknown, then: the next push sends our
          // figure whatever it is (a drop-ship SKU's target does not fall
          // with the sale, a warehouse SKU's does).
          for (const r of resolved) {
            await tx
              .update(ebayListingItems)
              .set({ lastPushedQty: null, pushRequestedAt: sql`coalesce(${ebayListingItems.pushRequestedAt}, now())` })
              .where(and(eq(ebayListingItems.channelId, ch.channel.id), eq(ebayListingItems.sku, r.line.sku!), ne(ebayListingItems.state, 'removed')));
          }
          // Paid on eBay: supplier orders for drop-ship lines, by the existing handler.
          await emitDomainEvent(tx, { companyId, eventType: 'order.paid', aggregateType: 'order', aggregateId: o.id, payload: { orderId: o.id, orderNumber: o.orderNumber, source: 'ebay' } });
          if (problems.length) {
            await new OrderHoldService().place(o.id, companyId, EBAY_HOLDER, `Stock has gone for: ${problems.join('; ')}`.slice(0, 300), { tx });
          }
        },
      },
    );

    // Warehouse lines take their units now, default warehouse first.
    const whs = await defaultWarehouseOrder();
    const stock = new StockItemService();
    let shortfall = 0;
    let warehouseLines = 0;
    for (let i = 0; i < resolved.length; i++) {
      if (sources[i]!.source !== 'WAREHOUSE') continue;
      warehouseLines++;
      let need = resolved[i]!.line.quantity;
      for (const w of whs) {
        if (need <= 0) break;
        const out = await stock.allocateToOrder(companyId, created.orderId, resolved[i]!.productId, w, need);
        need -= out.allocated;
      }
      shortfall += need;
    }
    if (warehouseLines > 0 && shortfall === 0 && problems.length === 0) {
      await db.transaction(async (tx) => {
        await tx.update(customerOrders).set({ status: 'ALLOCATED', updatedAt: new Date() }).where(eq(customerOrders.id, created.orderId));
        await emitDomainEvent(tx, { companyId, eventType: 'order.allocated', aggregateType: 'order', aggregateId: created.orderId, payload: { orderId: created.orderId, orderNumber: created.orderNumber, source: 'EBAY' } });
      });
    } else if (shortfall > 0 && problems.length === 0) {
      problems.push(`${shortfall} unit${shortfall === 1 ? '' : 's'} could not be allocated: stock went while the order was imported`);
      await new OrderHoldService().place(created.orderId, companyId, EBAY_HOLDER, problems.join('; ').slice(0, 300));
    }
    if (problems.length) {
      await raiseAlert({
        kind: 'order_stock_gone',
        causeKey: `order_stock_gone:${mapped.ebayOrderId}`,
        severity: 'urgent',
        channelId: ch.channel.id,
        message: `eBay order ${mapped.ebayOrderId} (${created.orderNumber}) is on hold: ${problems.join('; ')}. Find stock or cancel it on eBay before ${mapped.shipBy ? mapped.shipBy.toISOString().slice(0, 10) : 'its dispatch date'}.`,
        entityType: 'order',
        entityId: created.orderId,
      });
    }
    if (mapped.overseas) {
      await addOrderNote(created.orderId, mapped.viaInternationalHub ? 'eBay International Shipping: post to eBay’s UK hub; eBay handles customs and onward delivery.' : `Delivery outside ${ch.profile.homeCountry} (${mapped.countryCode ?? 'unknown country'}).`);
    }
    if (mapped.taxCollectedByEbay) await addOrderNote(created.orderId, 'eBay collected and remitted the tax on this order; it carries no VAT of ours.');
    // Unit prices are stored to the penny, so a promotion that does not divide
    // by the quantity can leave a penny or two between our total and eBay's.
    if (mapped.total !== null) {
      const [row] = await db.select({ grandTotal: customerOrders.grandTotal }).from(customerOrders).where(eq(customerOrders.id, created.orderId));
      const ours = Number(row?.grandTotal ?? 0);
      if (Math.abs(ours - mapped.total) >= 0.005) {
        const fmt = new Intl.NumberFormat('en', { style: 'currency', currency: mapped.currency });
        await addOrderNote(created.orderId, `eBay charged the buyer ${fmt.format(mapped.total)}; this order totals ${fmt.format(ours)} because a promotion did not divide evenly by the quantity. Use eBay's figure for refunds.`);
      }
    }
    for (const hook of importedHooks) await hook(ch, mapped.ebayOrderId, created.orderId);
    return { status: 'imported', orderId: created.orderId, orderNumber: created.orderNumber, held: problems.length > 0 } as const;
  });
}

/** Records a failed attempt; returns the attempt count. A third raises an alert. */
export async function recordImportFailure(channelId: string | null, ebayOrderId: string, reason: string): Promise<number> {
  const db = getDb();
  const res = await db.execute(sql`
    INSERT INTO ebay_order_errors (company_id, channel_id, ebay_order_id, reason)
    VALUES (${getSingletonCompanyId()}, ${channelId}, ${ebayOrderId}, ${reason.slice(0, 2000)})
    ON CONFLICT (ebay_order_id) WHERE resolved_at IS NULL
    DO UPDATE SET attempts = ebay_order_errors.attempts + 1, reason = EXCLUDED.reason, last_attempt_at = now(), updated_at = now()
    RETURNING attempts
  `);
  const attempts = Number((res.rows[0] as { attempts: number }).attempts);
  if (attempts >= IMPORT_ATTEMPTS) {
    await raiseAlert({
      kind: 'order_import_failed',
      causeKey: `order_import_failed:${ebayOrderId}`,
      severity: 'urgent',
      channelId,
      message: `eBay order ${ebayOrderId} could not be imported after ${attempts} attempts: ${reason}. See Integrations → eBay → Order errors.`,
      entityType: 'ebay_order',
      entityId: ebayOrderId,
    });
  }
  return attempts;
}

async function resolveImportError(ebayOrderId: string, resolution: string): Promise<void> {
  await getDb()
    .update(ebayOrderErrors)
    .set({ resolvedAt: new Date(), resolution, updatedAt: new Date() })
    .where(and(eq(ebayOrderErrors.ebayOrderId, ebayOrderId), isNull(ebayOrderErrors.resolvedAt)));
  await resolveAlert(`order_import_failed:${ebayOrderId}`);
}

/**
 * The job's body: import, and on failure record the attempt. Rethrows (so the
 * job is retried) until the third attempt; after that the error row and the
 * alert carry it.
 */
export async function importWithAttempts(channelId: string, ebayOrderId: string, opts: { order?: EbayOrder; rethrow?: boolean } = {}): Promise<ImportOutcome | { status: 'failed'; reason: string; attempts: number }> {
  try {
    const out = await importEbayOrder(channelId, ebayOrderId, opts);
    if (out.status === 'imported' || out.status === 'duplicate' || out.status === 'skipped') await resolveImportError(ebayOrderId, out.status);
    return out;
  } catch (err) {
    const reason = (err as Error).message;
    const attempts = await recordImportFailure(channelId, ebayOrderId, reason);
    if (opts.rethrow && attempts < IMPORT_ATTEMPTS) throw err;
    return { status: 'failed', reason, attempts };
  }
}

/** The Order errors screen's Retry. */
export async function retryImport(errorId: string): Promise<ImportOutcome | { status: 'failed'; reason: string; attempts: number }> {
  const [row] = await getDb().select().from(ebayOrderErrors).where(eq(ebayOrderErrors.id, errorId));
  if (!row) throw new EbayOrderImportError('That order error no longer exists');
  const channelId = row.channelId ?? (await listEbayChannels())[0]?.channel.id;
  if (!channelId) throw new EbayOrderImportError('No eBay channel');
  return importWithAttempts(channelId, row.ebayOrderId);
}

export async function markErrorResolved(errorId: string): Promise<boolean> {
  const rows = await getDb()
    .update(ebayOrderErrors)
    .set({ resolvedAt: new Date(), resolution: 'resolved by hand', updatedAt: new Date() })
    .where(and(eq(ebayOrderErrors.id, errorId), isNull(ebayOrderErrors.resolvedAt)))
    .returning({ ebayOrderId: ebayOrderErrors.ebayOrderId });
  if (rows[0]) await resolveAlert(`order_import_failed:${rows[0].ebayOrderId}`);
  return rows.length > 0;
}

export async function listOrderErrors(opts: { includeResolved?: boolean } = {}) {
  return getDb()
    .select()
    .from(ebayOrderErrors)
    .where(opts.includeResolved ? undefined : isNull(ebayOrderErrors.resolvedAt))
    .orderBy(desc(ebayOrderErrors.lastAttemptAt))
    .limit(500);
}

// ---------------------------------------------------------------------------
// The 5-minute poll
// ---------------------------------------------------------------------------

export interface PollResult {
  refused?: string;
  looked: number;
  imported: number;
  duplicates: number;
  skipped: number;
  failed: number;
  watermark: string | null;
}

export async function pollOrders(channelId: string, now: Date = new Date()): Promise<PollResult> {
  const ch = await loadEbayChannel(channelId);
  try {
    outboundMode('order-import', ch);
  } catch (err) {
    if (err instanceof EbayOutboundRefusedError) return { refused: err.reason, looked: 0, imported: 0, duplicates: 0, skipped: 0, failed: 0, watermark: null };
    throw err;
  }
  const raw = ch.channel.config?.orderPollWatermark;
  const watermark = typeof raw === 'string' ? new Date(raw) : new Date(now.getTime() - 86_400_000);
  const since = new Date(watermark.getTime() - POLL_OVERLAP_MS);
  const ctx = callContext(ch);
  const ebay = getEbay(getEbayTokens()).orders;
  const out: PollResult = { looked: 0, imported: 0, duplicates: 0, skipped: 0, failed: 0, watermark: null };
  // A failure listing the orders throws: the watermark stays where it was.
  for (let offset = 0; offset < 10_000; offset += 50) {
    const page = await ebay.getOrders(ctx, { modifiedSince: since.toISOString(), limit: 50, offset });
    for (const order of page.orders) {
      out.looked++;
      // An order already imported is checked again whatever its payment state:
      // a cancelled order is usually refunded by the time the poll sees it.
      const link = await linkFor(ch.channel.id, order.orderId);
      if (link) {
        out.duplicates++;
        for (const hook of seenAgainHooks) await hook(ch, order, link);
        continue;
      }
      if (order.orderPaymentStatus !== 'PAID' && order.orderPaymentStatus !== 'PARTIALLY_REFUNDED') {
        out.skipped++;
        continue;
      }
      const r = await importWithAttempts(ch.channel.id, order.orderId, { order });
      if (r.status === 'imported') out.imported++;
      else if (r.status === 'duplicate') out.duplicates++;
      else if (r.status === 'failed') out.failed++;
      else out.skipped++;
    }
    if (page.orders.length < 50) break;
  }
  await patchChannelConfig(ch.channel.id, { orderPollWatermark: now.toISOString(), lastSuccessfulOrderPollAt: now.toISOString() });
  out.watermark = now.toISOString();
  return out;
}

export async function runOrderPoll(now: Date = new Date()): Promise<Array<{ channelId: string } & PollResult>> {
  const out = [];
  const seenAccounts = new Set<string>();
  for (const ch of await listEbayChannels()) {
    if (!ch.account || ch.account.status !== 'connected') continue;
    // getOrders is account-wide: one poll per account (each order then finds its site).
    if (seenAccounts.has(ch.account.id)) continue;
    seenAccounts.add(ch.account.id);
    out.push({ channelId: ch.channel.id, ...(await pollOrders(ch.channel.id, now)) });
  }
  return out;
}

/** The channel an ORDER_CONFIRMATION should be imported through: the first connected eBay channel. */
export async function defaultImportChannel(): Promise<EbayChannel | undefined> {
  return (await listEbayChannels()).find((c) => c.account?.status === 'connected');
}

export async function queueImport(channelId: string, ebayOrderId: string, via: string): Promise<void> {
  await getDb().transaction((tx) =>
    emitDomainEvent(tx, { eventType: 'ebay.order_import_requested', aggregateType: 'ebay_order', aggregateId: undefined, payload: { channelId, ebayOrderId, via } }),
  );
}

