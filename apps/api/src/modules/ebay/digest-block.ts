/**
 * The eBay block of the daily digest (SPEC § Admin UI; runbook section 10):
 * orders imported, listings added and ended, errors, drift found overnight,
 * and anything waiting for a person. Covers the 24 hours before `nowMs`.
 */
import { and, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { ebayAlerts, ebayListings, ebayOrderErrors, ebayOrderLinks, ebaySyncLog, orderHolds } from '../../db/schema/index.js';
import { alertTitle } from './alert-mail.js';
import { CANCEL_HOLDER } from './cancellation.service.js';
import { listEbayChannels } from './ebay-channels.js';

export interface EbayDigestBlock {
  /** False when no eBay channel is connected: the digest leaves the block out. */
  connected: boolean;
  ordersImported: number;
  listingsAdded: number;
  listingsEnded: number;
  /** eBay calls that failed or have an unknown outcome. */
  callErrors: number;
  orderErrors: number;
  /** Differences found by last night's check, per channel name. */
  drift: Array<{ channel: string; differences: number; corrected: number; at: string }>;
  /** Open alerts by title. */
  waiting: Array<{ title: string; count: number }>;
  heldCancellations: number;
}

export async function ebayDigestBlock(nowMs = Date.now()): Promise<EbayDigestBlock> {
  const db = getDb();
  const since = new Date(nowMs - 24 * 3600_000);
  const channels = await listEbayChannels();
  const connected = channels.some((c) => c.account?.status === 'connected');
  const n = (rows: Array<{ n: number }>) => Number(rows[0]?.n ?? 0);

  const ordersImported = n(await db.select({ n: sql<number>`count(*)::int` }).from(ebayOrderLinks).where(gte(ebayOrderLinks.createdAt, since)));
  // Added: listings whose first successful publish was in the window (a content change publishes again).
  const added = await db.execute(sql`
    SELECT count(*)::int AS n FROM (
      SELECT entity_id, min(completed_at) AS first FROM ebay_sync_log
      WHERE status = 'succeeded' AND entity_type = 'ebay_listing' AND operation LIKE 'publishOffer%'
      GROUP BY entity_id
    ) x WHERE x.first >= ${since.toISOString()}`);
  const listingsAdded = Number((added.rows as Array<{ n: number }>)[0]?.n ?? 0);
  const listingsEnded = n(await db.select({ n: sql<number>`count(*)::int` }).from(ebayListings).where(and(eq(ebayListings.status, 'ended'), gte(ebayListings.endedAt, since))));
  const callErrors = n(await db.select({ n: sql<number>`count(*)::int` }).from(ebaySyncLog).where(and(inArray(ebaySyncLog.status, ['failed', 'ambiguous']), gte(ebaySyncLog.updatedAt, since))));
  const orderErrors = n(await db.select({ n: sql<number>`count(*)::int` }).from(ebayOrderErrors).where(isNull(ebayOrderErrors.resolvedAt)));

  const drift: EbayDigestBlock['drift'] = [];
  for (const ch of channels) {
    const r = ch.channel.config?.driftReport as { at?: string; differences?: unknown[]; corrected?: number } | undefined;
    if (r?.at && Date.parse(r.at) >= since.getTime()) drift.push({ channel: ch.channel.displayName, differences: r.differences?.length ?? 0, corrected: r.corrected ?? 0, at: r.at });
  }

  const open = await db.select({ kind: ebayAlerts.kind, n: sql<number>`count(*)::int` }).from(ebayAlerts).where(isNull(ebayAlerts.resolvedAt)).groupBy(ebayAlerts.kind);
  const waiting = open.map((a) => ({ title: alertTitle(a.kind), count: Number(a.n) })).sort((a, b) => b.count - a.count);
  const heldCancellations = n(await db.select({ n: sql<number>`count(*)::int` }).from(orderHolds).where(and(eq(orderHolds.holderKey, CANCEL_HOLDER), isNull(orderHolds.releasedAt))));

  return { connected, ordersImported, listingsAdded, listingsEnded, callErrors, orderErrors, drift, waiting, heldCancellations };
}

/** Plain lines for the logged digest (the agent-digest job logs, it does not email). */
export function ebayDigestLines(b: EbayDigestBlock): string[] {
  if (!b.connected && b.ordersImported === 0 && b.waiting.length === 0) return ['eBay: not connected.'];
  const lines = [
    `eBay: ${b.ordersImported} order${b.ordersImported === 1 ? '' : 's'} imported; ${b.listingsAdded} listed, ${b.listingsEnded} ended.`,
  ];
  if (b.callErrors || b.orderErrors) lines.push(`eBay problems: ${b.callErrors} failed call${b.callErrors === 1 ? '' : 's'}, ${b.orderErrors} order${b.orderErrors === 1 ? '' : 's'} not imported.`);
  for (const d of b.drift) lines.push(`eBay overnight check (${d.channel}): ${d.differences === 0 ? 'no differences' : `${d.differences} difference${d.differences === 1 ? '' : 's'}, ${d.corrected} corrected`}.`);
  if (b.waiting.length) lines.push(`Waiting for you on eBay: ${b.waiting.map((w) => `${w.title} (${w.count})`).join('; ')}.`);
  if (!b.callErrors && !b.orderErrors && !b.waiting.length) lines.push('eBay: nothing waiting for you.');
  return lines;
}
