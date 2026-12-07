/**
 * Cancellations (docs/ebay/SPEC.md § Cancellations; runbook section 9;
 * decisions B9, B26).
 *
 * Two routes ask for a check of one order: the ORDER_CANCELLATION_ACTIVITY
 * webhook (job `ebay-cancellation`) and the order poll, which reads each
 * changed order's cancel status. Either way the check reads the order from
 * eBay, turns its cancel status into an event, reads our facts fresh under a
 * per-order lock, and applies the decision table (cancellation-decision.ts).
 * Every action is keyed by state, so the same event delivered again, or by
 * both routes, acts once.
 *
 * B26: the Cancellation API is unverified until the sandbox smoke test. Any
 * error or unknown outcome on approve or create holds the order and raises an
 * alert; the order is never cancelled locally on a guess.
 *
 * Released stock is not pushed to eBay at once: the hourly reconcile raises
 * the quantity (SPEC § Stock after a cancellation).
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { getEnv } from '../../config/env.js';
import {
  creditNotes,
  customerOrders,
  ebayAlerts,
  ebayNotifications,
  ebayOrderLinks,
  invoiceLines,
  invoices,
  pickNotes,
  shippingLabels,
  supplierOrders,
} from '../../db/schema/index.js';
import { getEbay, type EbayCancellationReason, type EbayCancellationResult, type EbayOrder } from '../../integrations/ebay/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { emitDomainEvent } from '../../shared/events/emit.js';
import { OrderService } from '../orders/order.service.js';
import { StockItemService } from '../products/stock-item.service.js';
import { OrderHoldService } from '../orders/order-hold.service.js';
import { InvoiceService } from '../orders/invoice.service.js';
import { raiseAlert, resolveAlert } from './alerts.js';
import { decideCancellation, type CancelAction, type CancelEventKind, type CancelFacts } from './cancellation-decision.js';
import { callContext, loadEbayChannel, type EbayChannel } from './ebay-channels.js';
import { EbayOutboundRefusedError, outboundMode } from './guard.js';
import { registerNotificationHandler, replayNotification, type EbayNotificationEnvelope, type NotificationRow } from './inbox.js';
import { onEbayOrderImported, onImportedOrderSeenAgain } from './order-import.service.js';
import { addOrderNote, orderIdsIn } from './order-links.js';
import { runLogged } from './sync-log.js';
import { getEbayTokens } from './token.service.js';

/** The holder key of our cancellation hold (order_holds.holder_key). */
export const CANCEL_HOLDER = 'ebay-cancellation';
const SHIPPED = ['SHIPPED', 'PARTIALLY_SHIPPED', 'COMPLETED'];
/** Supplier order states in which the order may already be with the supplier. */
const SUPPLIER_OUT = ['PLACED', 'ACKNOWLEDGED', 'SHIPPED', 'DELIVERED', 'FAILED'];

export interface CancelEvent {
  kind: CancelEventKind;
  cancellationId: string | null;
}

export type CheckOutcome =
  | { status: 'not-imported' }
  | { status: 'no-change' }
  | { status: 'refused'; reason: string }
  | { status: 'applied'; event: CancelEvent; action: CancelAction['kind']; result: string };

/** The cancellation event an eBay order's cancel status stands for, given what we last saw. */
export function eventFromOrder(order: Pick<EbayOrder, 'cancelStatus'>, lastSeen: string | null, hint?: string | null): CancelEvent | null {
  const cs = order.cancelStatus;
  const requests = cs?.cancelRequests ?? [];
  const open = [...requests].reverse().find((r) => r.cancelRequestState === 'REQUESTED');
  if (cs?.cancelState === 'CANCELED') return { kind: 'completed', cancellationId: requests[requests.length - 1]?.cancelRequestId ?? hint ?? null };
  if (cs?.cancelState === 'IN_PROGRESS') return { kind: 'requested', cancellationId: open?.cancelRequestId ?? hint ?? null };
  // Declined or withdrawn only as a change from an open request: a rejected
  // request stays in the list for good and must not lift a later hold.
  if (lastSeen === 'IN_PROGRESS') return { kind: 'declined', cancellationId: hint ?? null };
  return null;
}

export function autoApproveOn(ch: EbayChannel): boolean {
  return getEnv().EBAY_CANCEL_AUTO_APPROVE && ch.settings.cancelAutoApprove;
}

/** Facts about our order, read fresh. */
export async function cancelFacts(orderId: string): Promise<CancelFacts & { invoiceId: string | null }> {
  const db = getDb();
  const [o] = await db.select({ status: customerOrders.status, ownLabel: customerOrders.ownLabel }).from(customerOrders).where(eq(customerOrders.id, orderId));
  if (!o) throw new Error(`order ${orderId} not found`);
  const [pick] = await db.select({ id: pickNotes.id }).from(pickNotes).where(and(eq(pickNotes.orderId, orderId), eq(pickNotes.status, 'CREATED')));
  const [label] = await db.select({ id: shippingLabels.id }).from(shippingLabels).where(and(eq(shippingLabels.orderId, orderId), eq(shippingLabels.status, 'CREATED')));
  const sos = await db.select({ status: supplierOrders.status }).from(supplierOrders).where(and(eq(supplierOrders.customerOrderId, orderId), isNull(supplierOrders.deletedAt)));
  const [inv] = await db.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.orderId, orderId), isNull(invoices.deletedAt))).limit(1);
  const holds = await new OrderHoldService().liveFor(orderId);
  return {
    cancelled: o.status === 'CANCELLED',
    shipped: SHIPPED.includes(o.status),
    invoiced: !!inv,
    invoiceId: inv?.id ?? null,
    picked: !!pick,
    labelled: !!label || !!o.ownLabel,
    supplierPlaced: sos.some((s) => SUPPLIER_OUT.includes(s.status)),
    heldForCancellation: holds.some((h) => h.holderKey === CANCEL_HOLDER),
  };
}

/**
 * Check one order's cancellation: read it from eBay (or use the copy the poll
 * already has), work out the event, and apply the decision.
 */
export async function checkCancellation(channelId: string, ebayOrderId: string, opts: { order?: EbayOrder; cancellationId?: string | null } = {}): Promise<CheckOutcome> {
  const db = getDb();
  const [link] = await db.select().from(ebayOrderLinks).where(and(eq(ebayOrderLinks.channelId, channelId), eq(ebayOrderLinks.ebayOrderId, ebayOrderId)));
  if (!link) return { status: 'not-imported' };
  const ch = await loadEbayChannel(channelId);
  let order = opts.order;
  if (!order) {
    try {
      outboundMode('order-import', ch);
    } catch (err) {
      if (err instanceof EbayOutboundRefusedError) return { status: 'refused', reason: err.reason };
      throw err;
    }
    order = (await getEbay(getEbayTokens()).orders.getOrder(callContext(ch), ebayOrderId)) ?? undefined;
    if (!order) return { status: 'no-change' };
  }
  const event = eventFromOrder(order, link.cancelState, opts.cancellationId);
  const seen = order.cancelStatus?.cancelState ?? null;
  const out: CheckOutcome = event ? await applyEvent(ch, link, event) : { status: 'no-change' };
  // Recorded only once the event has been applied, so a failure is tried again.
  if (seen !== link.cancelState) {
    await db.update(ebayOrderLinks).set({ cancelState: seen, updatedAt: new Date() }).where(eq(ebayOrderLinks.id, link.id));
  }
  return out;
}

/** Apply one event to one linked order, under a per-order lock so two routes cannot act at once. */
export async function applyEvent(ch: EbayChannel, link: typeof ebayOrderLinks.$inferSelect, event: CancelEvent): Promise<CheckOutcome> {
  return getDb().transaction(async (lockTx) => {
    await lockTx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ebay-cancel:${link.orderId}`}))`);
    const facts = await cancelFacts(link.orderId);
    const action = decideCancellation(event.kind, facts, { autoApprove: autoApproveOn(ch) });
    const result = await act(ch, link, event, facts, action);
    return { status: 'applied', event, action: action.kind, result } as const;
  });
}

async function act(ch: EbayChannel, link: typeof ebayOrderLinks.$inferSelect, event: CancelEvent, facts: CancelFacts & { invoiceId: string | null }, action: CancelAction): Promise<string> {
  const orderId = link.orderId;
  switch (action.kind) {
    case 'none':
      return action.reason;
    case 'hold':
      await hold(ch, link, action.reason);
      return 'held';
    case 'alert':
      await raiseAlert({ kind: 'ebay_cancellation_after_dispatch', causeKey: `ebay_cancellation_after_dispatch:${orderId}`, severity: 'urgent', channelId: ch.channel.id, entityType: 'order', entityId: orderId, message: `eBay order ${link.ebayOrderId}: ${action.reason}`, details: { ebayOrderId: link.ebayOrderId } });
      return 'alerted';
    case 'release': {
      const { released } = await new OrderHoldService().release(orderId, getSingletonCompanyId(), CANCEL_HOLDER);
      await resolveAlert(`ebay_cancellation_held:${orderId}`);
      await resolveAlert(`ebay_cancellation_reminder:${orderId}`);
      if (released) await addOrderNote(orderId, 'eBay: the cancellation request was declined or withdrawn, so the hold is lifted and the order carries on.');
      return released ? 'released' : 'nothing held';
    }
    case 'approve':
      return approve(ch, link, event);
    case 'cancel':
      await cancelLocally(ch, link, facts, 'eBay: the order was cancelled on eBay.');
      return 'cancelled';
    case 'credit': {
      const made = await creditInvoice(facts.invoiceId);
      if (action.alsoCancel) await cancelLocally(ch, link, facts, 'eBay: the order was cancelled on eBay after it was invoiced.');
      await raiseAlert({
        kind: 'ebay_cancelled_after_invoice',
        causeKey: `ebay_cancelled_after_invoice:${orderId}`,
        severity: 'urgent',
        channelId: ch.channel.id,
        entityType: 'order',
        entityId: orderId,
        message: `eBay order ${link.ebayOrderId} was cancelled on eBay after it was ${facts.shipped ? 'shipped' : 'invoiced'}. ${made ? 'A credit note was raised.' : facts.invoiceId ? 'It already has a credit note.' : 'It has no invoice, so no credit note was raised.'} Check what happens to the goods.`,
        details: { ebayOrderId: link.ebayOrderId, creditNote: made },
      });
      if (made) await addOrderNote(orderId, `eBay: cancelled on eBay after it was ${facts.shipped ? 'shipped' : 'invoiced'}; credit note ${made} raised.`);
      return made ? 'credited' : facts.invoiceId ? 'already credited' : 'no invoice';
    }
  }
}

/** Approve the buyer's request on eBay, then cancel here. Any doubt holds the order (B26). */
async function approve(ch: EbayChannel, link: typeof ebayOrderLinks.$inferSelect, event: CancelEvent): Promise<string> {
  let mode: 'live' | 'dry-run';
  try {
    mode = outboundMode('cancellation', ch);
  } catch (err) {
    if (!(err instanceof EbayOutboundRefusedError)) throw err;
    await hold(ch, link, `eBay buyer asked to cancel; not approved because ${err.reason}. Approve or decline on eBay.`);
    return 'held';
  }
  const ctx = callContext(ch);
  const ebay = getEbay(getEbayTokens()).orders;
  let cancellationId = event.cancellationId;
  try {
    if (!cancellationId) {
      const waiting = await ebay.sellerContractCancellations(ctx, { awaitingSellerOnly: true });
      cancellationId = waiting.find((c) => c.orderIds.includes(link.ebayOrderId))?.cancellationId ?? null;
    }
    if (!cancellationId) throw new Error('eBay did not say which cancellation request this is');
    const id = cancellationId;
    const res = await runLogged<EbayCancellationResult>(
      { channelId: ch.channel.id, accountId: ctx.accountId, api: 'cancellation', entityType: 'order', entityId: link.orderId, operation: 'approveContractCancellation', key: `ebay:cancel-approve:${id}`, request: { cancellationId: id, ebayOrderId: link.ebayOrderId } },
      () => ebay.approveContractCancellation(ctx, id),
      {
        mode,
        // After an unknown outcome: has the order been cancelled on eBay?
        reconcile: async () => {
          const o = await ebay.getOrder(ctx, link.ebayOrderId);
          return o?.cancelStatus?.cancelState === 'CANCELED'
            ? { done: true, result: { ok: true, cancellation: { cancellationId: id, status: 'COMPLETED', orderIds: [link.ebayOrderId] } } }
            : { done: false };
        },
      },
    );
    if (res.status === 'dry_run') {
      await hold(ch, link, 'eBay buyer asked to cancel; listing is in dry-run, so nothing was sent. Approve or decline on eBay.');
      return 'held';
    }
    if (!res.result.ok) throw new Error(`eBay refused the approval: ${res.result.errorType} ${res.result.message}`);
  } catch (err) {
    await hold(ch, link, 'eBay buyer asked to cancel; approving it on eBay failed. Check the request on eBay and approve or decline it there.', err);
    return 'held';
  }
  const facts = await cancelFacts(link.orderId);
  await cancelLocally(ch, link, facts, 'eBay: the buyer asked to cancel; approved on eBay automatically and cancelled here.');
  return 'approved';
}

async function hold(ch: EbayChannel, link: typeof ebayOrderLinks.$inferSelect, reason: string, err?: unknown): Promise<void> {
  const orderId = link.orderId;
  await new OrderHoldService().place(orderId, getSingletonCompanyId(), CANCEL_HOLDER, reason);
  const detail = err ? ` (${err instanceof Error ? err.message : String(err)})` : '';
  const { isNew } = await raiseAlert({
    kind: 'ebay_cancellation_held',
    causeKey: `ebay_cancellation_held:${orderId}`,
    severity: 'urgent',
    channelId: ch.channel.id,
    entityType: 'order',
    entityId: orderId,
    message: `eBay order ${link.ebayOrderId} is on hold: ${reason}${detail} eBay gives a limited time to answer.`,
    details: { ebayOrderId: link.ebayOrderId, heldAt: new Date().toISOString() },
  });
  if (isNew) await addOrderNote(orderId, `${reason}${detail}`);
}

/** Cancel our order: stock released, unplaced supplier orders cancelled, the cancellation hold lifted. */
async function cancelLocally(ch: EbayChannel, link: typeof ebayOrderLinks.$inferSelect, facts: CancelFacts, note: string): Promise<void> {
  const companyId = getSingletonCompanyId();
  const orderId = link.orderId;
  const db = getDb();
  // changeStatus releases allocated stock (only while the order is allocated, so once).
  await new OrderService().changeStatus(orderId, companyId, 'CANCELLED');
  // changeStatus releases stock only for an Allocated order; a held eBay order
  // stays Confirmed with some units taken, so release whatever it still holds.
  await new StockItemService().deallocateFromOrder(companyId, orderId);
  const dropped = await db
    .update(supplierOrders)
    .set({ status: 'CANCELLED', updatedAt: new Date() })
    .where(and(eq(supplierOrders.customerOrderId, orderId), eq(supplierOrders.status, 'PENDING')))
    .returning({ id: supplierOrders.id });
  await new OrderHoldService().release(orderId, companyId, CANCEL_HOLDER);
  await resolveAlert(`ebay_cancellation_held:${orderId}`);
  await resolveAlert(`ebay_cancellation_reminder:${orderId}`);
  const moving: string[] = [];
  // The label service has no void call: a person cancels the label with the courier.
  if (facts.labelled) moving.push('A shipping label was bought: cancel it with the courier.');
  if (facts.supplierPlaced) moving.push('A supplier order was already placed: contact the supplier.');
  const done = dropped.length ? [`${dropped.length} supplier order${dropped.length === 1 ? '' : 's'} not yet placed cancelled.`] : [];
  await addOrderNote(orderId, [note, ...done, ...moving].join(' '));
  if (moving.length) {
    await raiseAlert({
      kind: 'ebay_cancelled_goods_moving',
      causeKey: `ebay_cancelled_goods_moving:${orderId}`,
      severity: 'warning',
      channelId: ch.channel.id,
      entityType: 'order',
      entityId: orderId,
      message: `eBay order ${link.ebayOrderId} was cancelled. ${moving.join(' ')}`,
      details: { ebayOrderId: link.ebayOrderId },
    });
  }
}

/** A credit note for the whole invoice, unless it already has one. Returns its number, or null. */
async function creditInvoice(invoiceId: string | null): Promise<string | null> {
  if (!invoiceId) return null;
  const db = getDb();
  const [existing] = await db.select({ id: creditNotes.id }).from(creditNotes).where(and(eq(creditNotes.invoiceId, invoiceId), isNull(creditNotes.deletedAt))).limit(1);
  if (existing) return null;
  const lines = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId));
  const cn = await new InvoiceService().createCreditNote(invoiceId, getSingletonCompanyId(), 'ebay-integration', {
    dateOfCreditNote: new Date().toISOString().slice(0, 10),
    lines: lines.map((l) => ({ productId: l.productId, quantity: Number(l.quantity), pricePerUnit: Number(l.pricePerUnit), taxRate: Number(l.taxRate ?? 0) })),
  });
  return (cn as { creditNoteNumber?: string } | undefined)?.creditNoteNumber ?? 'raised';
}

/** "Cancel on eBay" from the order page: a seller cancellation with a reason, then cancelled here. */
export async function cancelOnEbay(orderId: string, reason: EbayCancellationReason): Promise<{ status: 'cancelled' | 'held' | 'refused'; reason?: string }> {
  const db = getDb();
  const [link] = await db.select().from(ebayOrderLinks).where(eq(ebayOrderLinks.orderId, orderId));
  if (!link) return { status: 'refused', reason: 'Not an eBay order' };
  const ch = await loadEbayChannel(link.channelId);
  const facts = await cancelFacts(orderId);
  if (facts.cancelled) return { status: 'refused', reason: 'The order is already cancelled' };
  if (facts.shipped) return { status: 'refused', reason: 'The order has shipped; cancel it on eBay instead' };
  let mode: 'live' | 'dry-run';
  try {
    mode = outboundMode('cancellation', ch);
  } catch (err) {
    if (err instanceof EbayOutboundRefusedError) return { status: 'refused', reason: err.reason };
    throw err;
  }
  const ctx = callContext(ch);
  const ebay = getEbay(getEbayTokens()).orders;
  try {
    const res = await runLogged<EbayCancellationResult>(
      { channelId: ch.channel.id, accountId: ctx.accountId, api: 'cancellation', entityType: 'order', entityId: orderId, operation: 'createOrderCancellation', key: `ebay:cancel-create:${orderId}`, request: { ebayOrderId: link.ebayOrderId, reason } },
      () => ebay.createOrderCancellation(ctx, link.ebayOrderId, reason),
      {
        mode,
        reconcile: async () => {
          const o = await ebay.getOrder(ctx, link.ebayOrderId);
          return o?.cancelStatus?.cancelState === 'CANCELED'
            ? { done: true, result: { ok: true, cancellation: { cancellationId: 'reconciled', status: 'COMPLETED', orderIds: [link.ebayOrderId] } } }
            : { done: false };
        },
      },
    );
    if (res.status === 'dry_run') return { status: 'refused', reason: 'Listing is in dry-run, so nothing was sent to eBay' };
    if (!res.result.ok) throw new Error(`eBay refused the cancellation: ${res.result.errorType} ${res.result.message}`);
  } catch (err) {
    await hold(ch, link, 'Cancelling this order on eBay failed. Check the order on eBay before doing anything else.', err);
    return { status: 'held', reason: err instanceof Error ? err.message : String(err) };
  }
  await db.update(ebayOrderLinks).set({ cancelState: 'CANCELED', updatedAt: new Date() }).where(eq(ebayOrderLinks.id, link.id));
  const out = await applyEvent(ch, link, { kind: 'completed', cancellationId: null });
  await addOrderNote(orderId, `eBay: cancelled by us on eBay (reason ${reason}).`);
  return out.status === 'applied' ? { status: 'cancelled' } : { status: 'held' };
}

/** Queue a check for an order (the webhook route). */
export async function queueCancellationCheck(link: { channelId: string; orderId: string; ebayOrderId: string }, cancellationId: string | null, source: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await emitDomainEvent(tx, {
      companyId: getSingletonCompanyId(),
      eventType: 'ebay.cancellation_check_requested',
      aggregateType: 'order',
      aggregateId: link.orderId,
      payload: { channelId: link.channelId, ebayOrderId: link.ebayOrderId, cancellationId, source },
    });
  });
}

/**
 * Hourly: a held cancellation still open 24 hours after it was held raises a
 * reminder, once. eBay gives sellers a limited window to answer.
 */
export async function runCancellationReminders(now = new Date()): Promise<{ reminded: number }> {
  const open = await getDb()
    .select()
    .from(ebayAlerts)
    .where(and(eq(ebayAlerts.kind, 'ebay_cancellation_held'), isNull(ebayAlerts.resolvedAt)));
  let reminded = 0;
  for (const a of open) {
    const heldAt = Date.parse(String((a.details as { heldAt?: string } | null)?.heldAt ?? ''));
    if (!Number.isFinite(heldAt) || now.getTime() - heldAt < 24 * 3600_000) continue;
    const { isNew } = await raiseAlert({
      kind: 'ebay_cancellation_reminder',
      causeKey: `ebay_cancellation_reminder:${a.entityId}`,
      severity: 'urgent',
      channelId: a.channelId,
      entityType: 'order',
      entityId: a.entityId ?? undefined,
      message: `Reminder: ${a.message}`,
      details: a.details as Record<string, unknown>,
    });
    if (isNew) reminded++;
  }
  return { reminded };
}

/** Cancellation webhooks stored before their order was imported: applied now it has been. */
async function replayWaitingFor(ebayOrderId: string): Promise<void> {
  const rows = await getDb()
    .select({ id: ebayNotifications.id })
    .from(ebayNotifications)
    .where(and(eq(ebayNotifications.topic, 'ORDER_CANCELLATION_ACTIVITY'), inArray(ebayNotifications.status, ['held', 'unhandled']), sql`position(${ebayOrderId} in ${ebayNotifications.payload}::text) > 0`));
  for (const r of rows) await replayNotification(r.id);
}

/**
 * ORDER_CANCELLATION_ACTIVITY: queue a check for each order it names. An order
 * not imported yet keeps the row held; the import replays it.
 */
async function handleCancellationActivity(row: NotificationRow): Promise<'processed' | 'ignored' | 'held'> {
  const data = ((row.payload as EbayNotificationEnvelope).notification?.data ?? {}) as { orderCancellation?: { cancellationId?: string } };
  const ebayOrderIds = orderIdsIn(data);
  if (ebayOrderIds.length === 0) return 'ignored';
  const cancellationId = data.orderCancellation?.cancellationId ?? null;
  let waiting = false;
  for (const id of ebayOrderIds) {
    const [link] = await getDb().select({ channelId: ebayOrderLinks.channelId, orderId: ebayOrderLinks.orderId, ebayOrderId: ebayOrderLinks.ebayOrderId }).from(ebayOrderLinks).where(eq(ebayOrderLinks.ebayOrderId, id));
    if (!link) {
      waiting = true;
      continue;
    }
    await queueCancellationCheck(link, cancellationId, 'webhook');
  }
  return waiting ? 'held' : 'processed';
}

let hooksInstalled = false;
export function installCancellationHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  registerNotificationHandler('ORDER_CANCELLATION_ACTIVITY', { needsOrderImport: true, handle: handleCancellationActivity });
  // The poll route: an order seen again whose cancel status moved, or is open.
  onImportedOrderSeenAgain(async (ch, order, link) => {
    const state = order.cancelStatus?.cancelState ?? null;
    if (state === link.cancelState && state !== 'IN_PROGRESS') return;
    try {
      await checkCancellation(ch.channel.id, order.orderId, { order });
    } catch (err) {
      // One order's trouble must not stop the poll (and new orders with it).
      await raiseAlert({
        kind: 'ebay_cancellation_check_failed',
        causeKey: `ebay_cancellation_check_failed:${link.orderId}`,
        severity: 'urgent',
        channelId: ch.channel.id,
        entityType: 'order',
        entityId: link.orderId,
        message: `eBay order ${order.orderId} has a cancellation that could not be handled: ${err instanceof Error ? err.message : String(err)}. The next poll tries again; check the order on eBay.`,
        details: { ebayOrderId: order.orderId },
      });
    }
  });
  onEbayOrderImported(async (_ch, ebayOrderId) => {
    await replayWaitingFor(ebayOrderId);
  });
}
installCancellationHooks();
