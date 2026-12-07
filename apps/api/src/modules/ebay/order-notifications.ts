/**
 * ORDER_CONFIRMATION: the buyer has checked out and paid. The payload names the
 * order but carries no prices, so the handler only queues the import, which
 * calls getOrder. Stored while EBAY_ORDER_IMPORT_ENABLED is off (held).
 */
import { defaultImportChannel, queueImport } from './order-import.service.js';
import { registerNotificationHandler, type NotificationRow } from './inbox.js';

async function handleOrderConfirmation(row: NotificationRow): Promise<'processed' | 'ignored'> {
  const data = ((row.payload as { notification?: { data?: { order?: { orderId?: string } } } }).notification?.data ?? {}) as { order?: { orderId?: string } };
  const orderId = data.order?.orderId;
  if (!orderId) return 'ignored';
  const ch = await defaultImportChannel();
  if (!ch) throw new Error('No connected eBay channel to import the order through');
  await queueImport(ch.channel.id, orderId, 'webhook');
  return 'processed';
}

export function installOrderNotificationHandlers(): void {
  registerNotificationHandler('ORDER_CONFIRMATION', { needsOrderImport: true, handle: handleOrderConfirmation });
}

installOrderNotificationHandlers();
