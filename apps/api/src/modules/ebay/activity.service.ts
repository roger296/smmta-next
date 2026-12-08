/**
 * The Activity screen and the alert list (runbook section 10): the sync log
 * (every eBay call, its result and retries), filtered by listing, order,
 * operation and result; and the alert records with their sent state.
 */
import { and, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { ebayAlerts, ebayListings, ebayOrderErrors, ebaySyncLog } from '../../db/schema/index.js';
import { getEnv } from '../../config/env.js';
import { listEbayChannels } from './ebay-channels.js';
import { switchStates } from './guard.js';
import { alertTitle } from './alert-mail.js';

export interface ActivityFilter {
  channelId?: string;
  listingId?: string;
  orderId?: string;
  operation?: string;
  /** succeeded, failed, ambiguous, in_progress, dry_run; 'problems' = failed or ambiguous. */
  status?: string;
  q?: string;
  page?: number;
  pageSize?: number;
}

const FAILURES = ['failed', 'ambiguous'];

export async function listActivity(f: ActivityFilter) {
  const db = getDb();
  const page = Math.max(1, f.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, f.pageSize ?? 50));
  // A listing's calls are keyed by the listing, and its items' calls by the listing too.
  const where = and(
    f.channelId ? eq(ebaySyncLog.channelId, f.channelId) : undefined,
    f.listingId ? and(eq(ebaySyncLog.entityType, 'ebay_listing'), eq(ebaySyncLog.entityId, f.listingId)) : undefined,
    f.orderId ? and(inArray(ebaySyncLog.entityType, ['order', 'ebay_order']), eq(ebaySyncLog.entityId, f.orderId)) : undefined,
    f.operation ? eq(ebaySyncLog.operation, f.operation) : undefined,
    f.status === 'problems' ? inArray(ebaySyncLog.status, FAILURES) : f.status ? eq(ebaySyncLog.status, f.status) : undefined,
    f.q ? or(ilike(ebaySyncLog.idempotencyKey, `%${f.q}%`), ilike(ebaySyncLog.error, `%${f.q}%`), eq(ebaySyncLog.entityId, f.q)) : undefined,
  );
  const rows = await db
    .select({
      id: ebaySyncLog.id,
      at: ebaySyncLog.createdAt,
      updatedAt: ebaySyncLog.updatedAt,
      api: ebaySyncLog.api,
      operation: ebaySyncLog.operation,
      entityType: ebaySyncLog.entityType,
      entityId: ebaySyncLog.entityId,
      status: ebaySyncLog.status,
      attempts: ebaySyncLog.attempts,
      httpStatus: ebaySyncLog.httpStatus,
      error: ebaySyncLog.error,
      request: ebaySyncLog.requestExcerpt,
      response: ebaySyncLog.responseExcerpt,
      completedAt: ebaySyncLog.completedAt,
    })
    .from(ebaySyncLog)
    .where(where)
    .orderBy(desc(ebaySyncLog.updatedAt))
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  const [total] = await db.select({ n: sql<number>`count(*)::int` }).from(ebaySyncLog).where(where);
  return { rows, total: Number(total?.n ?? 0), page, pageSize };
}

/** The operations seen in the log, for the filter's choices. */
export async function activityOperations(): Promise<string[]> {
  const rows = await getDb().selectDistinct({ op: ebaySyncLog.operation }).from(ebaySyncLog).orderBy(ebaySyncLog.operation).limit(200);
  return rows.map((r) => r.op);
}

export async function listAlerts(opts: { includeResolved?: boolean; kind?: string; limit?: number } = {}) {
  const rows = await getDb()
    .select()
    .from(ebayAlerts)
    .where(and(opts.includeResolved ? undefined : isNull(ebayAlerts.resolvedAt), opts.kind ? eq(ebayAlerts.kind, opts.kind) : undefined))
    .orderBy(desc(ebayAlerts.lastRaisedAt))
    .limit(Math.min(500, opts.limit ?? 200));
  return rows.map((a) => ({
    id: a.id,
    kind: a.kind,
    title: alertTitle(a.kind),
    severity: a.severity,
    message: a.message,
    entityType: a.entityType,
    entityId: a.entityId,
    count: a.count,
    firstRaisedAt: a.createdAt,
    lastRaisedAt: a.lastRaisedAt,
    sentAt: a.sentAt,
    resolvedAt: a.resolvedAt,
  }));
}

/** A person marks an alert dealt with. */
export async function resolveAlertById(id: string): Promise<boolean> {
  const rows = await getDb()
    .update(ebayAlerts)
    .set({ resolvedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(ebayAlerts.id, id), isNull(ebayAlerts.resolvedAt)))
    .returning({ id: ebayAlerts.id });
  return rows.length > 0;
}

/** Counts for the digest and the connector: listings by status, open alerts, order errors. */
export async function listingCounts(channelId?: string): Promise<Record<string, number>> {
  const rows = await getDb()
    .select({ status: ebayListings.status, n: sql<number>`count(*)::int` })
    .from(ebayListings)
    .where(and(isNull(ebayListings.deletedAt), channelId ? eq(ebayListings.channelId, channelId) : undefined))
    .groupBy(ebayListings.status);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}


/**
 * Everything worth knowing in one call (connector tool admin_ebay_status):
 * environment and switches, each channel's connection, pause, last clean
 * order poll and listing counts, open alerts and orders not imported.
 */
export async function ebaySummary() {
  const channels = await listEbayChannels();
  const out = [];
  for (const ch of channels) {
    out.push({
      channelId: ch.channel.id,
      name: ch.channel.displayName,
      marketplaceId: ch.profile.marketplaceId,
      connected: ch.account?.status === 'connected',
      accountStatus: ch.account?.status ?? 'not_connected',
      refreshTokenExpiresAt: ch.account?.refreshExpiresAt ?? null,
      paused: ch.paused,
      lastSuccessfulOrderPoll: (ch.channel.config?.lastSuccessfulOrderPollAt as string | undefined) ?? null,
      listings: await listingCounts(ch.channel.id),
    });
  }
  const alerts = await listAlerts({ limit: 50 });
  const [errs] = await getDb().select({ n: sql<number>`count(*)::int` }).from(ebayOrderErrors).where(isNull(ebayOrderErrors.resolvedAt));
  return {
    environment: getEnv().EBAY_ENV,
    switches: switchStates(),
    channels: out,
    openAlerts: alerts.map((a) => ({ title: a.title, severity: a.severity, message: a.message, count: a.count, lastRaisedAt: a.lastRaisedAt, sent: !!a.sentAt })),
    orderErrors: Number(errs?.n ?? 0),
  };
}
