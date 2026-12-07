/**
 * Worker handlers for the eBay integration. Installed by installFeatureHandlers.
 * Each is idempotent, so a retry or an overlapping run does no harm.
 */
import type { Logger } from 'pino';
import { setHandler } from '../../../worker/handlers.js';
import { runTokenCheck } from '../token-check.js';
import { processNotification } from '../inbox.js';
import { eventPayload } from '../../email/jobs/event-payload.js';

export function installEbayHandlers(logger: Logger): void {
  const log = logger.child({ module: 'ebay' });

  setHandler('ebay-token-check', async () => {
    const res = await runTokenCheck();
    if (res.warned.length) log.warn({ accounts: res.warned.length }, 'eBay refresh token expiring soon');
  });

  setHandler('ebay-notification-process', async (data) => {
    const payload = await eventPayload<{ notificationRowId?: string }>(data);
    if (!payload?.notificationRowId) return;
    const out = await processNotification(payload.notificationRowId);
    if (out === 'unhandled' || out === 'held') log.info({ out }, 'eBay notification stored for later');
  });
}
