/**
 * Sending eBay alerts (docs/ebay/SPEC.md § Alerts; runbook section 10).
 * Alert records are raised everywhere in the integration with one open row
 * per cause; this sends each row once, to EBAY_ALERT_EMAIL (else
 * SUPPLIER_ORDER_ALERT_EMAIL), through the platform's staff-mail path
 * (integrations/sendgrid), the same way the email system's own alerts go. A
 * cause raised again bumps the row's count and is not sent again; once it is
 * resolved, a new occurrence is a new row and is sent.
 *
 * Also here: the "no successful order poll for 30 minutes" watch.
 */
import { and, asc, isNull } from 'drizzle-orm';
import { eq } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { getEnv } from '../../config/env.js';
import { ebayAlerts } from '../../db/schema/index.js';
import { getSendGrid } from '../../integrations/sendgrid/sendgrid.js';
import { raiseAlert, resolveAlert, type AlertRow } from './alerts.js';
import { listEbayChannels, patchChannelConfig } from './ebay-channels.js';

/** Human titles for each kind, for the subject line and the admin. */
export const ALERT_TITLES: Record<string, string> = {
  order_import_failed: 'An eBay order could not be imported',
  order_stock_gone: 'An eBay order is on hold: no stock',
  ebay_cancellation_held: 'An eBay cancellation request is waiting for you',
  ebay_cancellation_reminder: 'Reminder: an eBay cancellation request is still waiting',
  ebay_cancellation_after_dispatch: 'An eBay buyer asked to cancel a shipped order',
  ebay_cancelled_after_invoice: 'An invoiced eBay order was cancelled',
  ebay_cancelled_goods_moving: 'A cancelled eBay order had a label or supplier order',
  ebay_cancellation_check_failed: 'An eBay cancellation could not be handled',
  ebay_dispatch_late: 'An eBay order is close to its dispatch-by time',
  ebay_tracking_missing: 'An eBay order shipped without a tracking number',
  ebay_fulfilment_failed: 'eBay refused tracking for an order',
  authorisation_revoked: 'eBay authorisation was withdrawn',
  token_expiring: 'eBay authorisation expires soon',
  order_poll_stale: 'eBay orders have not been checked for 30 minutes',
  drift_found: 'The nightly eBay check found differences',
  listing_error: 'eBay refused a listing',
  listing_ended_by_ebay: 'eBay ended or blocked a listing',
  ebay_return: 'An eBay return was opened',
  ebay_inquiry: 'An eBay item-not-received case was opened',
};

export function alertTitle(kind: string): string {
  return ALERT_TITLES[kind] ?? `eBay: ${kind.replace(/_/g, ' ')}`;
}

export function alertRecipient(): string {
  const env = getEnv();
  return (env.EBAY_ALERT_EMAIL || env.SUPPLIER_ORDER_ALERT_EMAIL || '').trim();
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function renderAlertEmail(a: Pick<AlertRow, 'kind' | 'message' | 'severity' | 'entityType' | 'entityId'>): { subject: string; html: string } {
  const base = getEnv().ADMIN_BASE_URL.replace(/\/+$/, '');
  const link = a.entityType === 'order' && a.entityId ? `${base}/orders/${encodeURIComponent(a.entityId)}` : `${base}/integrations/ebay/activity`;
  const subject = `${a.severity === 'urgent' ? '[Urgent] ' : ''}${alertTitle(a.kind)}`;
  const html = `<p>${esc(a.message)}</p><p><a href="${esc(link)}">Open it in the admin</a> · all eBay alerts are under Integrations → eBay → Activity.</p>`;
  return { subject, html };
}

/** Send every open alert not yet sent. Returns how many were sent. */
export async function sendPendingAlerts(): Promise<{ sent: number; failed: number; to: string | null }> {
  const to = alertRecipient();
  const db = getDb();
  const rows = await db.select().from(ebayAlerts).where(and(isNull(ebayAlerts.sentAt), isNull(ebayAlerts.resolvedAt))).orderBy(asc(ebayAlerts.createdAt)).limit(100);
  if (!to) return { sent: 0, failed: 0, to: null };
  let sent = 0;
  let failed = 0;
  for (const a of rows) {
    const { subject, html } = renderAlertEmail(a);
    try {
      await getSendGrid().send({ to, category: 'transactional', subject, html, idempotencyKey: `ebay-alert:${a.id}` });
      await db.update(ebayAlerts).set({ sentAt: new Date(), updatedAt: new Date() }).where(eq(ebayAlerts.id, a.id));
      sent++;
    } catch {
      // Stays unsent and shown in the admin; the next run tries again.
      failed++;
    }
  }
  return { sent, failed, to };
}

/**
 * SPEC alert: no successful order poll for 30 minutes, for each connected
 * channel while order import is on. Resolved by the next clean poll. The 30
 * minutes count from the later of the last clean poll and the moment this
 * watch first saw import on (config `orderPollWatchSince`), so switching
 * import on after a long break does not raise a false alarm.
 */
export async function runOrderPollWatch(now = new Date()): Promise<{ stale: string[] }> {
  const stale: string[] = [];
  const on = getEnv().EBAY_ORDER_IMPORT_ENABLED;
  for (const ch of await listEbayChannels()) {
    const causeKey = `order_poll_stale:${ch.channel.id}`;
    const since = ch.channel.config?.orderPollWatchSince;
    if (!on || !ch.account || ch.account.status !== 'connected') {
      // Off: forget when watching started, so turning it on gives the poll its 30 minutes.
      if (since) await patchChannelConfig(ch.channel.id, { orderPollWatchSince: null });
      await resolveAlert(causeKey);
      continue;
    }
    if (typeof since !== 'string') await patchChannelConfig(ch.channel.id, { orderPollWatchSince: now.toISOString() });
    const watchingFrom = typeof since === 'string' ? Date.parse(since) : now.getTime();
    const raw = ch.channel.config?.lastSuccessfulOrderPollAt;
    const lastPoll = typeof raw === 'string' ? Date.parse(raw) : 0;
    const last = Math.max(lastPoll, watchingFrom, ch.account.connectedAt?.getTime() ?? 0);
    if (now.getTime() - last <= 30 * 60_000) {
      await resolveAlert(causeKey);
      continue;
    }
    stale.push(ch.channel.id);
    await raiseAlert({
      kind: 'order_poll_stale',
      causeKey,
      severity: 'urgent',
      channelId: ch.channel.id,
      message: `eBay orders on ${ch.channel.displayName} have not been checked successfully since ${typeof raw === 'string' ? new Date(last).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'the account was connected'}. New eBay orders may be missing; check the worker and Integrations → eBay → Activity.`,
    });
  }
  return { stale };
}
