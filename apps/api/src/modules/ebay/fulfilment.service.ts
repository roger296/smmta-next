/**
 * Tracking back to eBay (docs/ebay/SPEC.md § Orders, Tracking back to eBay;
 * runbook section 8). Job `ebay-fulfilment-push`.
 *
 * An eBay order is split into parcels:
 *   - `wh`: the lines we ship from the warehouse, with the order's own courier
 *     and tracking number, once the order has shipped;
 *   - `so:<supplierOrderId>`: one per supplier order, with the lines that
 *     supplier sends and the courier and tracking number it returned, once
 *     that supplier order has shipped.
 * Each parcel becomes one shipping fulfilment on eBay naming its line item ids
 * and quantities. The idempotency key is the order plus the parcel, so a rerun
 * or a retry after an unknown outcome never makes a second fulfilment: an
 * unknown outcome is settled by reading the order's fulfilments back.
 *
 * A parcel with no tracking number is not sent: the order gets a note and an
 * alert is recorded. An unmapped courier is sent as eBay's "Other" and noted.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { customerOrders, ebayOrderLinks, ebaySyncLog, orderLines, supplierOrders } from '../../db/schema/index.js';
import { getEbay, EbayHttpError, type EbayCallContext, type EbayShippingFulfillmentInput } from '../../integrations/ebay/index.js';
import { emitDomainEvent } from '../../shared/events/emit.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { raiseAlert, resolveAlert } from './alerts.js';
import { carrierCodeFor, cleanTrackingNumber } from './carriers.js';
import { callContext, loadEbayChannel, type EbayChannel } from './ebay-channels.js';
import { EbayOutboundRefusedError, outboundAllowed, outboundMode } from './guard.js';
import { addOrderNote } from './order-links.js';
import { runLogged } from './sync-log.js';
import { getEbayTokens } from './token.service.js';

const SHIPPED_ORDER = ['SHIPPED', 'PARTIALLY_SHIPPED', 'COMPLETED'];
const SHIPPED_SUPPLIER = ['SHIPPED', 'DELIVERED'];

export interface Parcel {
  key: string;
  source: 'warehouse' | 'supplier';
  supplierOrderId?: string;
  /** Shipped, so ready to tell eBay about. */
  shipped: boolean;
  courierName: string | null;
  trackingNumber: string | null;
  shippedDate: string | null;
  lineItems: Array<{ lineItemId: string; quantity: number }>;
}

export type ParcelOutcome =
  | 'sent'
  | 'already-sent'
  | 'not-shipped'
  | 'no-tracking'
  | 'failed'
  | 'dry-run';

export type PushOutcome =
  | { status: 'not-ebay' }
  | { status: 'refused'; reason: string }
  | { status: 'done'; parcels: Array<{ key: string; outcome: ParcelOutcome; carrierCode?: string; unmappedCourier?: string; error?: string }>; allSent: boolean };

export function fulfilmentKey(orderId: string, parcelKey: string): string {
  return `ebay:fulfilment:${orderId}:${parcelKey}`;
}

/** The order's parcels as they stand now. Null when the order is not an eBay order. */
export async function parcelsFor(orderId: string): Promise<{ link: typeof ebayOrderLinks.$inferSelect; parcels: Parcel[] } | null> {
  const db = getDb();
  const [link] = await db.select().from(ebayOrderLinks).where(eq(ebayOrderLinks.orderId, orderId));
  if (!link) return null;
  const [order] = await db
    .select({ status: customerOrders.status, courierName: customerOrders.courierName, trackingNumber: customerOrders.trackingNumber, shippedDate: customerOrders.shippedDate })
    .from(customerOrders)
    .where(eq(customerOrders.id, orderId));
  if (!order) return null;
  const lines = await db
    .select({ id: orderLines.id, fulfilmentSource: orderLines.fulfilmentSource, supplierId: orderLines.supplierId })
    .from(orderLines)
    .where(and(eq(orderLines.orderId, orderId), isNull(orderLines.deletedAt)));
  const byLine = new Map(lines.map((l) => [l.id, l]));
  const sos = await db
    .select()
    .from(supplierOrders)
    .where(and(eq(supplierOrders.customerOrderId, orderId), isNull(supplierOrders.deletedAt)));

  const items = link.lineItems.filter((li) => byLine.has(li.orderLineId));
  const parcels: Parcel[] = [];
  const warehouseItems = items.filter((li) => byLine.get(li.orderLineId)!.fulfilmentSource !== 'SUPPLIER');
  if (warehouseItems.length) {
    parcels.push({
      key: 'wh',
      source: 'warehouse',
      shipped: SHIPPED_ORDER.includes(order.status),
      courierName: order.courierName,
      trackingNumber: order.trackingNumber,
      shippedDate: order.shippedDate ? String(order.shippedDate) : null,
      lineItems: warehouseItems.map((li) => ({ lineItemId: li.lineItemId, quantity: li.quantity })),
    });
  }
  for (const so of sos) {
    if (so.status === 'CANCELLED') continue;
    const mine = items.filter((li) => {
      const l = byLine.get(li.orderLineId)!;
      return l.fulfilmentSource === 'SUPPLIER' && l.supplierId === so.supplierId;
    });
    if (!mine.length) continue;
    parcels.push({
      key: `so:${so.id}`,
      source: 'supplier',
      supplierOrderId: so.id,
      shipped: SHIPPED_SUPPLIER.includes(so.status),
      courierName: so.trackingCarrier,
      trackingNumber: so.trackingNumber,
      shippedDate: so.shippedAt ? so.shippedAt.toISOString().slice(0, 10) : null,
      lineItems: mine.map((li) => ({ lineItemId: li.lineItemId, quantity: li.quantity })),
    });
  }
  return { link, parcels };
}

/** Tell eBay about every shipped parcel of this order that it has not yet been told about. */
export async function pushFulfilment(orderId: string, opts: { skipFailed?: boolean } = {}): Promise<PushOutcome> {
  const found = await parcelsFor(orderId);
  if (!found) return { status: 'not-ebay' };
  const { link, parcels } = found;
  const ch = await loadEbayChannel(link.channelId);
  let mode: 'live' | 'dry-run';
  try {
    mode = outboundMode('fulfilment', ch);
  } catch (err) {
    if (err instanceof EbayOutboundRefusedError) return { status: 'refused', reason: err.reason };
    throw err;
  }
  const ctx = callContext(ch);
  const out: Extract<PushOutcome, { status: 'done' }> = { status: 'done', parcels: [], allSent: false };
  let retryLater: unknown = null;

  for (const p of parcels) {
    if (!p.shipped) {
      out.parcels.push({ key: p.key, outcome: 'not-shipped' });
      continue;
    }
    if (opts.skipFailed && (await syncStatus(fulfilmentKey(orderId, p.key))) === 'failed') {
      // eBay refused it: it waits for a person to fix it and press Send again.
      out.parcels.push({ key: p.key, outcome: 'failed', error: 'refused by eBay earlier; waiting for Send again' });
      continue;
    }
    const tracking = cleanTrackingNumber(p.trackingNumber);
    const causeKey = `ebay_tracking_missing:${orderId}:${p.key}`;
    if (!tracking) {
      const { isNew } = await raiseAlert({
        kind: 'ebay_tracking_missing',
        causeKey,
        severity: 'warning',
        channelId: ch.channel.id,
        entityType: 'order',
        entityId: orderId,
        message: `eBay order ${link.ebayOrderId} shipped ${p.source === 'supplier' ? 'by a supplier ' : ''}with no tracking number, so eBay has not been told. Add the tracking number and press Send again.`,
        details: { ebayOrderId: link.ebayOrderId, parcel: p.key },
      });
      if (isNew) await addOrderNote(orderId, `eBay: no tracking number for the ${parcelLabel(p)}, so nothing was sent to eBay. Add it and press Send again on the eBay card.`);
      out.parcels.push({ key: p.key, outcome: 'no-tracking' });
      continue;
    }
    await resolveAlert(causeKey);

    const carrier = carrierCodeFor(p.courierName, ch.settings.carrierMap);
    const input: EbayShippingFulfillmentInput = {
      lineItems: p.lineItems,
      shippingCarrierCode: carrier.code,
      trackingNumber: tracking,
      ...(p.shippedDate ? { shippedDate: shippedAt(p.shippedDate) } : {}),
    };
    try {
      const res = await sendParcel(ch, ctx, link.ebayOrderId, orderId, p, input, mode);
      const outcome: ParcelOutcome = res === 'dry-run' ? 'dry-run' : res === 'skipped' ? 'already-sent' : 'sent';
      if (outcome === 'sent' && !carrier.mapped) {
        await addOrderNote(orderId, `eBay: courier "${p.courierName ?? ''}" has no eBay carrier code, so it was sent as "${carrier.code}". Add it to the courier map in Integrations → eBay.`);
      }
      out.parcels.push({ key: p.key, outcome, carrierCode: carrier.code, ...(carrier.mapped ? {} : { unmappedCourier: p.courierName ?? '' }) });
      await resolveAlert(`ebay_fulfilment_failed:${orderId}:${p.key}`);
    } catch (err) {
      if (err instanceof EbayHttpError && err.status >= 400 && err.status < 500 && err.status !== 429) {
        // eBay refused it outright: a person must look, a retry would get the same answer.
        await raiseAlert({
          kind: 'ebay_fulfilment_failed',
          causeKey: `ebay_fulfilment_failed:${orderId}:${p.key}`,
          severity: 'warning',
          channelId: ch.channel.id,
          entityType: 'order',
          entityId: orderId,
          message: `eBay refused the tracking for order ${link.ebayOrderId}: ${err.message}`,
          details: { ebayOrderId: link.ebayOrderId, parcel: p.key, status: err.status },
        });
        out.parcels.push({ key: p.key, outcome: 'failed', error: err.message });
        continue;
      }
      // Unknown outcome, rate limit or server trouble: the job retries (reconciling first).
      out.parcels.push({ key: p.key, outcome: 'failed', error: err instanceof Error ? err.message : String(err) });
      retryLater ??= err;
    }
  }

  const ready = out.parcels.filter((p) => p.outcome !== 'not-shipped');
  out.allSent = out.parcels.length > 0 && out.parcels.every((p) => p.outcome === 'sent' || p.outcome === 'already-sent');
  if (ready.some((p) => p.outcome === 'sent' || p.outcome === 'already-sent')) {
    await getDb()
      .update(ebayOrderLinks)
      .set({ fulfilmentPushedAt: sql`coalesce(${ebayOrderLinks.fulfilmentPushedAt}, now())`, updatedAt: new Date() })
      .where(eq(ebayOrderLinks.id, link.id));
  }
  if (retryLater) throw retryLater;
  return out;
}

async function sendParcel(
  ch: EbayChannel,
  ctx: EbayCallContext,
  ebayOrderId: string,
  orderId: string,
  p: Parcel,
  input: EbayShippingFulfillmentInput,
  mode: 'live' | 'dry-run',
): Promise<'sent' | 'skipped' | 'dry-run'> {
  const ebay = getEbay(getEbayTokens());
  const wanted = new Set(input.lineItems.map((l) => l.lineItemId));
  const res = await runLogged(
    {
      channelId: ch.channel.id,
      accountId: ctx.accountId,
      api: 'fulfillment',
      entityType: 'order',
      entityId: orderId,
      operation: 'createShippingFulfillment',
      key: fulfilmentKey(orderId, p.key),
      request: { ebayOrderId, ...input },
    },
    () => ebay.orders.createShippingFulfillment(ctx, ebayOrderId, input),
    {
      mode,
      // After an unknown outcome: is there already a fulfilment with this tracking number for these lines?
      reconcile: async () => {
        const existing = await ebay.orders.getShippingFulfillments(ctx, ebayOrderId);
        const match = existing.find(
          (f) => cleanTrackingNumber(f.trackingNumber) === input.trackingNumber && f.lineItems.some((l) => wanted.has(l.lineItemId)),
        );
        return match ? { done: true, result: { fulfillmentId: match.fulfillmentId } } : { done: false };
      },
    },
  );
  if (res.status === 'dry_run') return 'dry-run';
  return res.skipped ? 'skipped' : 'sent';
}

/** Midday on the ship date, or now if that is still to come: eBay refuses a shipped date in the future. */
export function shippedAt(date: string, now = new Date()): string {
  const midday = Date.parse(`${date}T12:00:00.000Z`);
  return new Date(Math.min(midday, now.getTime())).toISOString();
}

function parcelLabel(p: Parcel): string {
  return p.source === 'warehouse' ? 'warehouse parcel' : 'supplier parcel';
}

/** Each parcel's state for the order page: sent when, failed why, or not yet. */
export async function fulfilmentStatus(orderId: string) {
  const found = await parcelsFor(orderId);
  if (!found) return null;
  const rows = await getDb()
    .select({ key: ebaySyncLog.idempotencyKey, status: ebaySyncLog.status, httpStatus: ebaySyncLog.httpStatus, completedAt: ebaySyncLog.completedAt, error: ebaySyncLog.error, updatedAt: ebaySyncLog.updatedAt })
    .from(ebaySyncLog)
    .where(and(eq(ebaySyncLog.entityType, 'order'), eq(ebaySyncLog.entityId, orderId), eq(ebaySyncLog.operation, 'createShippingFulfillment')));
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return found.parcels.map((p) => {
    const row = byKey.get(fulfilmentKey(orderId, p.key));
    return {
      key: p.key,
      source: p.source,
      shipped: p.shipped,
      courierName: p.courierName,
      trackingNumber: p.trackingNumber,
      lineCount: p.lineItems.length,
      status: row ? parcelLogStatus(row) : (p.shipped ? (cleanTrackingNumber(p.trackingNumber) ? 'not_sent' : 'no_tracking') : 'not_shipped'),
      sentAt: row?.status === 'succeeded' ? row.completedAt : null,
      error: row?.status === 'succeeded' ? null : (row?.error ?? null),
    };
  });
}

async function syncStatus(key: string): Promise<string | null> {
  const [row] = await getDb().select({ status: ebaySyncLog.status, httpStatus: ebaySyncLog.httpStatus }).from(ebaySyncLog).where(eq(ebaySyncLog.idempotencyKey, key));
  return row ? parcelLogStatus(row) : null;
}

/**
 * A parcel's log row as the screens and the sweep see it: 'failed' only when
 * eBay refused it (a 4xx other than 429), which waits for a person; a failure
 * eBay did not decide (rate limit, connection) is 'retry', which the sweep sends.
 */
export function parcelLogStatus(row: { status: string; httpStatus: number | null }): string {
  if (row.status !== 'failed') return row.status;
  return row.httpStatus !== null && row.httpStatus >= 400 && row.httpStatus < 500 && row.httpStatus !== 429 ? 'failed' : 'retry';
}

/**
 * Hourly: eBay orders of the last 30 days with a shipped parcel eBay has not
 * been told about (sent while paused or switched off, or interrupted) are
 * pushed again. A parcel eBay refused is left for a person.
 */
export async function sweepPendingFulfilments(opts: { now?: Date; channelId?: string } = {}): Promise<{ looked: number; pushed: number; errors: number }> {
  const since = new Date((opts.now ?? new Date()).getTime() - 30 * 86_400_000);
  const links = await getDb()
    .select({ orderId: ebayOrderLinks.orderId, channelId: ebayOrderLinks.channelId })
    .from(ebayOrderLinks)
    .where(and(sql`${ebayOrderLinks.createdAt} >= ${since.toISOString()}`, opts.channelId ? eq(ebayOrderLinks.channelId, opts.channelId) : undefined));
  const allowed = new Map<string, boolean>();
  let pushed = 0;
  let errors = 0;
  for (const l of links) {
    if (!allowed.has(l.channelId)) {
      const ch = await loadEbayChannel(l.channelId);
      allowed.set(l.channelId, outboundAllowed('fulfilment', ch) && ch.account?.status === 'connected');
    }
    if (!allowed.get(l.channelId)) continue;
    const status = await fulfilmentStatus(l.orderId);
    if (!status?.some((p) => p.shipped && (p.status === 'not_sent' || p.status === 'retry' || p.status === 'ambiguous' || p.status === 'in_progress'))) continue;
    try {
      await pushFulfilment(l.orderId, { skipFailed: true });
      pushed++;
    } catch {
      errors++;
    }
  }
  return { looked: links.length, pushed, errors };
}

/** Queue the push for an eBay order (nothing for any other order). */
export async function requestFulfilmentPush(orderId: string, reason: string): Promise<boolean> {
  const db = getDb();
  const [link] = await db.select({ id: ebayOrderLinks.id }).from(ebayOrderLinks).where(eq(ebayOrderLinks.orderId, orderId));
  if (!link) return false;
  await db.transaction(async (tx) => {
    await emitDomainEvent(tx, {
      companyId: getSingletonCompanyId(),
      eventType: 'ebay.fulfilment_push_requested',
      aggregateType: 'order',
      aggregateId: orderId,
      payload: { orderId, reason },
    });
  });
  return true;
}

/**
 * Daily: eBay orders within 24 hours of their dispatch-by date (or past it)
 * and not shipped. One alert per order; resolved once it ships.
 */
export async function runDispatchWatch(now = new Date()): Promise<{ late: number; resolved: number }> {
  const db = getDb();
  const rows = await db
    .select({ orderId: ebayOrderLinks.orderId, channelId: ebayOrderLinks.channelId, ebayOrderId: ebayOrderLinks.ebayOrderId, shipBy: ebayOrderLinks.shipBy, status: customerOrders.status, cancelState: ebayOrderLinks.cancelState })
    .from(ebayOrderLinks)
    .innerJoin(customerOrders, eq(customerOrders.id, ebayOrderLinks.orderId));
  const horizon = now.getTime() + 24 * 3600_000;
  let late = 0;
  let resolved = 0;
  for (const r of rows) {
    const causeKey = `ebay_dispatch_late:${r.orderId}`;
    const done = SHIPPED_ORDER.includes(r.status) || r.status === 'CANCELLED' || r.cancelState === 'CANCELED';
    if (done) {
      if (await resolveAlert(causeKey)) resolved++;
      continue;
    }
    if (!r.shipBy || r.shipBy.getTime() > horizon) continue;
    const overdue = r.shipBy.getTime() < now.getTime();
    const { isNew } = await raiseAlert({
      kind: 'ebay_dispatch_late',
      causeKey,
      severity: overdue ? 'urgent' : 'warning',
      channelId: r.channelId,
      entityType: 'order',
      entityId: r.orderId,
      message: overdue
        ? `eBay order ${r.ebayOrderId} is past its dispatch-by time and has not shipped.`
        : `eBay order ${r.ebayOrderId} must be dispatched within 24 hours and has not shipped.`,
      details: { ebayOrderId: r.ebayOrderId, shipBy: r.shipBy.toISOString() },
    });
    if (isNew) late++;
  }
  return { late, resolved };
}

