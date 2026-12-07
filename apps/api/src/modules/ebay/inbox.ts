/**
 * The webhook inbox (docs/ebay/SPEC.md § Notifications; decisions B29, B30).
 *
 * `storeNotification` runs inside the request: one insert keyed by eBay's
 * notification id and, only for a new row, a domain event in the same
 * transaction that queues `ebay-notification-process`. A duplicate delivery
 * stores nothing and queues nothing.
 *
 * `processNotification` runs in the worker and dispatches by topic to the
 * handler registry. A topic with no handler yet is marked `unhandled`; an
 * order topic while EBAY_ORDER_IMPORT_ENABLED is off is marked `held`. Both
 * can be replayed later. Sections 7 and 9 register the order and cancellation
 * handlers.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { getEnv } from '../../config/env.js';
import { channelAccounts, customers, ebayNotifications } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { emitDomainEvent } from '../../shared/events/index.js';
import { raiseAlert } from './alerts.js';
import { pauseChannelsForAccount } from './ebay-channels.js';
import { addOrderNote, findOrderIdForEbayOrder, orderIdsIn } from './order-links.js';

export type NotificationRow = typeof ebayNotifications.$inferSelect;

export interface EbayNotificationEnvelope {
  metadata?: { topic?: string; schemaVersion?: string };
  notification?: { notificationId?: string; eventDate?: string; publishDate?: string; data?: Record<string, unknown> };
}

export interface NotificationHandler {
  /** Order topics wait while EBAY_ORDER_IMPORT_ENABLED is off. */
  needsOrderImport: boolean;
  /** 'held': kept for later (e.g. its order is not imported yet); replayed when it can be applied. */
  handle: (row: NotificationRow) => Promise<'processed' | 'ignored' | 'held'>;
}

const handlers = new Map<string, NotificationHandler>();

export function registerNotificationHandler(topic: string, handler: NotificationHandler): void {
  handlers.set(topic, handler);
}

export function unregisterNotificationHandler(topic: string): void {
  handlers.delete(topic);
}

export function hasNotificationHandler(topic: string): boolean {
  return handlers.has(topic);
}

export class MalformedNotificationError extends Error {
  constructor(detail: string) {
    super(`eBay notification could not be read: ${detail}`);
    this.name = 'MalformedNotificationError';
  }
}

export async function storeNotification(envelope: EbayNotificationEnvelope): Promise<{ stored: boolean; id: string | null }> {
  const notificationId = envelope.notification?.notificationId;
  const topic = envelope.metadata?.topic;
  if (!notificationId || !topic) throw new MalformedNotificationError('no notification id or topic');
  const eventDate = envelope.notification?.eventDate ? new Date(envelope.notification.eventDate) : null;
  const db = getDb();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(ebayNotifications)
      .values({
        companyId: getSingletonCompanyId(),
        notificationId,
        topic,
        payload: envelope as object,
        eventDate: eventDate && !Number.isNaN(eventDate.getTime()) ? eventDate : null,
      })
      .onConflictDoNothing({ target: ebayNotifications.notificationId })
      .returning({ id: ebayNotifications.id });
    if (!row) return { stored: false, id: null };
    await emitDomainEvent(tx, {
      eventType: 'ebay.notification_received',
      aggregateType: 'ebay_notification',
      aggregateId: row.id,
      payload: { notificationRowId: row.id, topic },
    });
    return { stored: true, id: row.id };
  });
}

async function setStatus(id: string, status: string, error: string | null = null): Promise<void> {
  await getDb()
    .update(ebayNotifications)
    .set({ status, error, processedAt: status === 'processed' || status === 'ignored' ? new Date() : null, updatedAt: new Date() })
    .where(eq(ebayNotifications.id, id));
}

export type ProcessOutcome = 'processed' | 'ignored' | 'unhandled' | 'held' | 'already_done' | 'missing';

export async function processNotification(rowId: string): Promise<ProcessOutcome> {
  const db = getDb();
  const [row] = await db.select().from(ebayNotifications).where(eq(ebayNotifications.id, rowId));
  if (!row) return 'missing';
  if (row.status === 'processed' || row.status === 'ignored') return 'already_done';
  const handler = handlers.get(row.topic);
  if (!handler) {
    await setStatus(row.id, 'unhandled');
    return 'unhandled';
  }
  if (handler.needsOrderImport && !getEnv().EBAY_ORDER_IMPORT_ENABLED) {
    await setStatus(row.id, 'held');
    return 'held';
  }
  // Claim the row, so the queued job and a replay cannot both run the handler.
  // A claim older than ten minutes is from a worker that died; it may be taken over.
  const claimed = await db
    .update(ebayNotifications)
    .set({ status: 'processing', attempts: sql`${ebayNotifications.attempts} + 1`, updatedAt: new Date() })
    .where(
      and(
        eq(ebayNotifications.id, row.id),
        sql`(${ebayNotifications.status} IN ('received', 'unhandled', 'held', 'failed') OR (${ebayNotifications.status} = 'processing' AND ${ebayNotifications.updatedAt} < now() - interval '10 minutes'))`,
      ),
    )
    .returning({ id: ebayNotifications.id });
  if (claimed.length === 0) return 'already_done';
  try {
    const out = await handler.handle(row);
    await setStatus(row.id, out);
    return out;
  } catch (err) {
    await setStatus(row.id, 'failed', (err as Error).message.slice(0, 2000));
    throw err;
  }
}

/** Replay one inbox row: processed and ignored rows are left alone unless forced. */
export async function replayNotification(rowId: string, opts: { force?: boolean } = {}): Promise<ProcessOutcome> {
  if (opts.force) {
    await getDb().update(ebayNotifications).set({ status: 'received', processedAt: null, updatedAt: new Date() }).where(eq(ebayNotifications.id, rowId));
  }
  return processNotification(rowId);
}

/** Replay every row of a topic left unhandled or held (once its handler exists, or its switch is on). */
export async function replayWaiting(topic: string): Promise<Record<string, number>> {
  const db = getDb();
  const rows = await db
    .select({ id: ebayNotifications.id })
    .from(ebayNotifications)
    .where(and(eq(ebayNotifications.topic, topic), inArray(ebayNotifications.status, ['unhandled', 'held', 'received'])))
    .orderBy(ebayNotifications.receivedAt)
    .limit(1000);
  const counts: Record<string, number> = {};
  for (const r of rows) {
    // One row's failure (recorded on the row) must not stop the rest, or the order poll after them.
    const out = await processNotification(r.id).catch(() => 'failed' as const);
    counts[out] = (counts[out] ?? 0) + 1;
  }
  return counts;
}

export async function listNotifications(opts: { topic?: string; status?: string; limit?: number } = {}): Promise<NotificationRow[]> {
  const db = getDb();
  return db
    .select()
    .from(ebayNotifications)
    .where(and(opts.topic ? eq(ebayNotifications.topic, opts.topic) : undefined, opts.status ? eq(ebayNotifications.status, opts.status) : undefined))
    .orderBy(desc(ebayNotifications.receivedAt))
    .limit(Math.min(opts.limit ?? 50, 500));
}

function dataOf(row: NotificationRow): Record<string, unknown> {
  return ((row.payload as EbayNotificationEnvelope).notification?.data ?? {}) as Record<string, unknown>;
}

// ---- Handlers in this section ---------------------------------------------

/** AUTHORIZATION_REVOCATION: the seller (or eBay) withdrew consent. */
async function handleRevocation(row: NotificationRow): Promise<'processed'> {
  const db = getDb();
  const d = dataOf(row) as { username?: string; userId?: string; revokeReason?: string };
  const all = await db.select().from(channelAccounts).where(and(eq(channelAccounts.provider, 'ebay'), eq(channelAccounts.status, 'connected')));
  const matched = all.filter((a) => a.externalUserId && (a.externalUserId === d.userId || a.externalUserId === d.username));
  // One deployment serves one business: when the notice names no account we
  // know, every connected eBay account is treated as revoked (the safe side).
  const targets = matched.length ? matched : all;
  for (const a of targets) {
    await db.update(channelAccounts).set({ status: 'revoked', accessTokenEnc: null, accessTokenExpiresAt: null, lastError: `Authorisation revoked (${d.revokeReason ?? 'no reason given'})`, updatedAt: new Date() }).where(eq(channelAccounts.id, a.id));
    await pauseChannelsForAccount(a.id, 'eBay authorisation revoked');
    await raiseAlert({
      kind: 'authorisation_revoked',
      causeKey: `authorisation_revoked:${a.id}`,
      severity: 'urgent',
      message: `eBay withdrew this application’s access (${d.revokeReason ?? 'no reason given'}). The eBay channels are paused. Reconnect from Integrations → eBay → Connection, then resume.`,
      entityType: 'channel_account',
      entityId: a.id,
    });
  }
  return 'processed';
}

/** MARKETPLACE_ACCOUNT_DELETION (B30): flag the buyer; the nightly step anonymises later. */
async function handleAccountDeletion(row: NotificationRow): Promise<'processed' | 'ignored'> {
  const db = getDb();
  const d = dataOf(row) as { username?: string; userId?: string };
  const ids = [d.username, d.userId].filter((x): x is string => !!x);
  if (ids.length === 0) return 'ignored';
  const now = new Date().toISOString();
  const idArray = sql`ARRAY[${sql.join(ids.map((i) => sql`${i}`), sql`, `)}]::text[]`;
  // Set deletionRequestedAt on every matching ebay entry of every matching customer.
  await db.execute(sql`
    UPDATE ${customers}
    SET marketplace_usernames = (
      SELECT jsonb_agg(
        CASE WHEN e->>'marketplace' = 'ebay' AND (e->>'username' = ANY(${idArray}) OR e->>'userId' = ANY(${idArray}))
             THEN e || jsonb_build_object('deletionRequestedAt', ${now}::text)
             ELSE e END)
      FROM jsonb_array_elements(marketplace_usernames) e
    ), updated_at = now()
    WHERE EXISTS (
      SELECT 1 FROM jsonb_array_elements(marketplace_usernames) e
      WHERE e->>'marketplace' = 'ebay' AND (e->>'username' = ANY(${idArray}) OR e->>'userId' = ANY(${idArray}))
    )
  `);
  return 'processed';
}

/** ORDER_RETURN_ACTIVITY and ORDER_INQUIRY_ACTIVITY (B29): note, alert, nothing else. */
function returnOrInquiry(kind: 'return' | 'inquiry') {
  return async (row: NotificationRow): Promise<'processed'> => {
    const d = dataOf(row) as { activityType?: string; orderReturn?: { returnId?: string }; orderInquiry?: { inquiryId?: string } };
    const caseId = kind === 'return' ? d.orderReturn?.returnId : d.orderInquiry?.inquiryId;
    const what = kind === 'return' ? 'return' : 'item-not-received case';
    const ebayOrderIds = orderIdsIn(d);
    for (const ebayOrderId of ebayOrderIds) {
      const orderId = await findOrderIdForEbayOrder(ebayOrderId);
      if (orderId) await addOrderNote(orderId, `eBay ${what} ${caseId ?? ''}: ${d.activityType ?? 'activity'}. Handle it in eBay Seller Hub; raise any credit note by hand.`.replace('  ', ' '));
    }
    await raiseAlert({
      kind: kind === 'return' ? 'ebay_return' : 'ebay_inquiry',
      causeKey: `${kind}:${caseId ?? row.notificationId}:${d.activityType ?? ''}`,
      message: `eBay ${what} ${caseId ?? ''} (${d.activityType ?? 'activity'}) on order ${ebayOrderIds.join(', ') || 'unknown'}. Returns are handled in eBay Seller Hub for now.`,
      entityType: 'ebay_order',
      entityId: ebayOrderIds[0],
      details: { notificationId: row.notificationId },
    });
    return 'processed';
  };
}

export function installBaseNotificationHandlers(): void {
  registerNotificationHandler('AUTHORIZATION_REVOCATION', { needsOrderImport: false, handle: handleRevocation });
  registerNotificationHandler('MARKETPLACE_ACCOUNT_DELETION', { needsOrderImport: false, handle: handleAccountDeletion });
  registerNotificationHandler('ORDER_RETURN_ACTIVITY', { needsOrderImport: true, handle: returnOrInquiry('return') });
  registerNotificationHandler('ORDER_INQUIRY_ACTIVITY', { needsOrderImport: true, handle: returnOrInquiry('inquiry') });
}

installBaseNotificationHandlers();
