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

  setHandler('ebay-notification-process', async (data) => {
    const payload = await eventPayload<{ notificationRowId?: string }>(data);
    if (!payload?.notificationRowId) return;
    const out = await processNotification(payload.notificationRowId);
    if (out === 'unhandled' || out === 'held') log.info({ out }, 'eBay notification stored for later');
  });
}
