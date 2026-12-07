/**
 * Worker handlers for the eBay integration. Installed by installFeatureHandlers.
 * Each is idempotent, so a retry or an overlapping run does no harm.
 */
import type { Logger } from 'pino';
import { setHandler } from '../../../worker/handlers.js';
import { runTokenCheck } from '../token-check.js';
import { processNotification } from '../inbox.js';
import { eventPayload } from '../../email/jobs/event-payload.js';
import { runEvaluate } from '../evaluate.service.js';
import { publishListing } from '../publish.service.js';
import { handleStockLevelChanged, runDriftCheck, runStockSync } from '../stock-sync.service.js';
import { importWithAttempts, runOrderPoll } from '../order-import.service.js';
import { replayWaiting } from '../inbox.js';
import { pushFulfilment, runDispatchWatch, sweepPendingFulfilments } from '../fulfilment.service.js';
import { checkCancellation, runCancellationReminders } from '../cancellation.service.js';
import { runOrderPollWatch, sendPendingAlerts } from '../alert-mail.js';
import '../order-notifications.js';

/** Order topics stored (held) while order import was off; the poll replays them once it is on. */
export const WAITS_FOR_IMPORT = ['ORDER_CONFIRMATION', 'ORDER_CANCELLATION_ACTIVITY', 'ORDER_RETURN_ACTIVITY', 'ORDER_INQUIRY_ACTIVITY'];

export function installEbayHandlers(logger: Logger): void {
  const log = logger.child({ module: 'ebay' });

  setHandler('ebay-token-check', async () => {
    const res = await runTokenCheck();
    if (res.warned.length) log.warn({ accounts: res.warned.length }, 'eBay refresh token expiring soon');
  });

  setHandler('ebay-listing-evaluate', async () => {
    for (const r of await runEvaluate()) {
      if (r.queued || r.ended) log.info(r, 'eBay listings evaluated');
    }
  });

  setHandler('ebay-listing-publish', async (data) => {
    const payload = await eventPayload<{ listingId?: string }>(data);
    if (!payload?.listingId) return;
    const out = await publishListing(payload.listingId);
    if (out === 'refused') log.info({ listingId: payload.listingId }, 'eBay listing left queued: listing switched off or paused');
    else if (out === 'error') log.warn({ listingId: payload.listingId }, 'eBay refused a listing');
  });

  setHandler('ebay-stock-push', async (data) => {
    const payload = await eventPayload<{ productIds?: string[]; reason?: string }>(data);
    if (payload) await handleStockLevelChanged(payload);
  });

  setHandler('ebay-stock-sync', async () => {
    for (const r of await runStockSync()) {
      if (r.calls || r.refused) log.info(r, 'eBay stock and prices reconciled');
    }
  });

  setHandler('ebay-drift-check', async () => {
    for (const r of await runDriftCheck()) {
      if (r.differences.length) log.warn({ differences: r.differences.length, corrected: r.corrected }, 'eBay drift found and corrected');
    }
  });

  setHandler('ebay-order-import', async (data) => {
    const payload = await eventPayload<{ channelId?: string; ebayOrderId?: string }>(data);
    if (!payload?.channelId || !payload.ebayOrderId) return;
    const out = await importWithAttempts(payload.channelId, payload.ebayOrderId, { rethrow: true });
    if (out.status === 'failed') log.warn({ ebayOrderId: payload.ebayOrderId, attempts: out.attempts }, 'eBay order could not be imported');
  });

  setHandler('ebay-order-poll', async () => {
    // Webhook events stored while import was off (or before this handler existed) go first.
    for (const topic of WAITS_FOR_IMPORT) await replayWaiting(topic);
    for (const r of await runOrderPoll()) {
      if (r.imported || r.failed) log.info(r, 'eBay orders polled');
    }
  });

  setHandler('ebay-fulfilment-push', async (data) => {
    const payload = await eventPayload<{ orderId?: string }>(data);
    if (!payload?.orderId) return;
    const out = await pushFulfilment(payload.orderId);
    if (out.status === 'refused') log.info({ orderId: payload.orderId, reason: out.reason }, 'eBay tracking not sent');
    else if (out.status === 'done' && out.parcels.some((p) => p.outcome === 'no-tracking' || p.outcome === 'failed')) {
      log.warn({ orderId: payload.orderId, parcels: out.parcels }, 'eBay tracking not sent for every parcel');
    }
  });

  setHandler('ebay-fulfilment-sweep', async () => {
    const res = await sweepPendingFulfilments();
    if (res.pushed || res.errors) log.info(res, 'eBay tracking sent for parcels missed earlier');
  });

  setHandler('ebay-cancellation', async (data) => {
    const payload = await eventPayload<{ channelId?: string; ebayOrderId?: string; cancellationId?: string | null }>(data);
    if (!payload?.channelId || !payload.ebayOrderId) return;
    const out = await checkCancellation(payload.channelId, payload.ebayOrderId, { cancellationId: payload.cancellationId ?? null });
    if (out.status === 'applied' && out.action !== 'none') log.info({ ebayOrderId: payload.ebayOrderId, action: out.action, result: out.result }, 'eBay cancellation handled');
  });

  setHandler('ebay-alerts', async () => {
    const watch = await runOrderPollWatch();
    if (watch.stale.length) log.warn(watch, 'eBay order poll has not succeeded for 30 minutes');
    const res = await sendPendingAlerts();
    if (res.sent || res.failed) log.info(res, 'eBay alerts sent');
    if (!res.to) log.warn('eBay alerts not sent: no EBAY_ALERT_EMAIL or SUPPLIER_ORDER_ALERT_EMAIL');
  });

  setHandler('ebay-cancellation-reminder', async () => {
    const res = await runCancellationReminders();
    if (res.reminded) log.warn(res, 'eBay cancellation requests still waiting after 24 hours');
  });

  setHandler('ebay-dispatch-watch', async () => {
    const res = await runDispatchWatch();
    if (res.late) log.warn(res, 'eBay orders close to their dispatch-by time and not shipped');
  });

  setHandler('ebay-notification-process', async (data) => {
    const payload = await eventPayload<{ notificationRowId?: string }>(data);
    if (!payload?.notificationRowId) return;
    const out = await processNotification(payload.notificationRowId);
    if (out === 'unhandled' || out === 'held') log.info({ out }, 'eBay notification stored for later');
  });
}
