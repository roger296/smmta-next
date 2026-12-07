/**
 * Stock and price sync (docs/ebay/SPEC.md § Stock and price sync; decision B8).
 *
 *  Immediate  `stock.level_changed` marks the products' live eBay items; one
 *             push pass per channel (never two at once) sends every marked
 *             SKU whose quantity is now LOWER than last pushed. A burst of
 *             changes is merged into one pass. Increases wait for the reconcile.
 *  Hourly     every live item's quantity and price against the last values
 *             pushed; only differences are sent (`ebay-stock-sync`, :25).
 *  Nightly    eBay is read back, differences corrected and reported
 *             (`ebay-drift-check`, 03:30 UK), plus the account-deletion step.
 *
 *  Revision limit: eBay allows 250 revisions per listing per day. Each
 *  variation updated counts once against its listing. Above the channel's soft limit (200),
 *  increases and price rises wait for the next day; decreases still go.
 */
import { createHash } from 'node:crypto';
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { getEnv } from '../../config/env.js';
import { customerOrders, customers, ebayListingItems, ebayListings } from '../../db/schema/index.js';
import { EbayRateLimitError, getEbay, type EbayCallContext, type EbayPriceQuantityRequest } from '../../integrations/ebay/index.js';
import { raiseAlert, resolveAlert } from './alerts.js';
import { callContext, listEbayChannels, loadEbayChannel, patchChannelConfig, type EbayChannel } from './ebay-channels.js';
import { EbayOutboundRefusedError, outboundMode } from './guard.js';
import { canTransition, type ListingState } from './lifecycle.js';
import { quantityFor } from './listing-engine.js';
import { CHUNK, loadProductFacts } from './listing-facts.js';
import { runLogged } from './sync-log.js';
import { getEbayTokens } from './token.service.js';

export interface LiveItem {
  itemId: string;
  listingId: string;
  productId: string;
  sku: string;
  offerId: string;
  lastPushedQty: number | null;
  lastPushedPrice: string | null;
  listingStatus: ListingState;
  revisionsToday: number;
  revisionsDay: string | null;
  outOfStockSince: Date | null;
}

export interface Target {
  qty: number;
  price: string | null;
}

export interface PushResult {
  refused?: string;
  rateLimitedUntil?: string;
  calls: number;
  skusSent: number;
  waitingForTomorrow: number;
}

const BATCH = 25; // bulkUpdatePriceQuantity takes at most 25 SKUs

export function siteDay(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function revisionsUsed(item: Pick<LiveItem, 'revisionsDay' | 'revisionsToday'>, today: string): number {
  return item.revisionsDay === today ? item.revisionsToday : 0;
}

/** Items on listings that are live on eBay (an item number, not ended), with an offer. */
export async function loadLiveItems(channelId: string, filter: { productIds?: string[]; listingIds?: string[]; markedOnly?: boolean; limit?: number } = {}): Promise<LiveItem[]> {
  const db = getDb();
  const rows = await db
    .select({
      itemId: ebayListingItems.id,
      listingId: ebayListingItems.listingId,
      productId: ebayListingItems.productId,
      sku: ebayListingItems.sku,
      offerId: ebayListingItems.offerId,
      lastPushedQty: ebayListingItems.lastPushedQty,
      lastPushedPrice: ebayListingItems.lastPushedPrice,
      listingStatus: ebayListings.status,
      revisionsToday: ebayListings.revisionsToday,
      revisionsDay: ebayListings.revisionsDay,
      outOfStockSince: ebayListings.outOfStockSince,
    })
    .from(ebayListingItems)
    .innerJoin(ebayListings, eq(ebayListings.id, ebayListingItems.listingId))
    .where(
      and(
        eq(ebayListingItems.channelId, channelId),
        eq(ebayListingItems.state, 'active'),
        isNotNull(ebayListingItems.offerId),
        isNotNull(ebayListings.ebayListingId),
        ne(ebayListings.status, 'ended'),
        filter.productIds ? inArray(ebayListingItems.productId, filter.productIds.length ? filter.productIds : ['00000000-0000-0000-0000-000000000000']) : undefined,
        filter.listingIds ? inArray(ebayListingItems.listingId, filter.listingIds.length ? filter.listingIds : ['00000000-0000-0000-0000-000000000000']) : undefined,
        filter.markedOnly ? isNotNull(ebayListingItems.pushRequestedAt) : undefined,
      ),
    )
    .limit(filter.limit ?? 1_000_000);
  return rows.map((r) => ({ ...r, offerId: r.offerId!, listingStatus: r.listingStatus as ListingState }));
}

/** What eBay should show for each item now: the quantity formula and the channel price. */
export async function targetsFor(ch: EbayChannel, items: LiveItem[]): Promise<Map<string, Target>> {
  const out = new Map<string, Target>();
  const productIds = [...new Set(items.map((i) => i.productId))];
  for (let i = 0; i < productIds.length; i += CHUNK) {
    const facts = await loadProductFacts(ch.channel.id, productIds.slice(i, i + CHUNK));
    for (const [id, f] of facts) out.set(id, { qty: f.deleted ? 0 : quantityFor(f, ch), price: f.price === null ? null : f.price.toFixed(2) });
  }
  return out;
}

export interface PlannedUpdate {
  item: LiveItem;
  qty: number | null;
  price: string | null;
}

/**
 * Which values to send. `decreasesOnly`: the immediate push. Otherwise both
 * directions, except that a listing at or over the soft limit sends only
 * decreases (quantity down, price down).
 */
export function planUpdates(items: LiveItem[], targets: Map<string, Target>, opts: { decreasesOnly: boolean; softLimit: number; today: string }): { updates: PlannedUpdate[]; waiting: number } {
  const updates: PlannedUpdate[] = [];
  let waiting = 0;
  for (const item of items) {
    const t = targets.get(item.productId);
    if (!t) continue;
    const limited = opts.decreasesOnly || revisionsUsed(item, opts.today) >= opts.softLimit;
    let qty: number | null = null;
    let price: string | null = null;
    if (item.lastPushedQty === null || t.qty !== item.lastPushedQty) {
      // Unknown (null) is always sent: eBay may be showing more than we have.
      if (!limited || item.lastPushedQty === null || t.qty < item.lastPushedQty) qty = t.qty;
      else if (!opts.decreasesOnly) waiting++;
    }
    if (t.price !== null && t.price !== item.lastPushedPrice) {
      const down = item.lastPushedPrice !== null && Number(t.price) < Number(item.lastPushedPrice);
      if (!limited || down) price = t.price;
      else if (!opts.decreasesOnly) waiting++;
    }
    if (qty !== null || price !== null) updates.push({ item, qty, price });
  }
  return { updates, waiting };
}

/** Sends planned updates, grouped by listing, 25 SKUs per call; records what eBay accepted. */
export async function sendUpdates(ch: EbayChannel, ctx: EbayCallContext, updates: PlannedUpdate[], reason: string): Promise<{ calls: number; sent: number }> {
  const db = getDb();
  const startedAt = await dbClock();
  const ebay = getEbay(getEbayTokens()).listing;
  const byListing = new Map<string, PlannedUpdate[]>();
  for (const u of updates) byListing.set(u.item.listingId, [...(byListing.get(u.item.listingId) ?? []), u]);
  let calls = 0;
  let sent = 0;
  const now = new Date();
  const today = siteDay(now, ch.profile.timeZone);
  for (const [listingId, list] of byListing) {
    for (let i = 0; i < list.length; i += BATCH) {
      const batch = list.slice(i, i + BATCH);
      const requests: EbayPriceQuantityRequest[] = batch.map((u) => ({
        sku: u.item.sku,
        ...(u.qty !== null ? { shipToLocationAvailability: { quantity: u.qty } } : {}),
        offers: [
          {
            offerId: u.item.offerId,
            ...(u.qty !== null ? { availableQuantity: u.qty } : {}),
            ...(u.price !== null ? { price: { value: u.price, currency: ch.profile.currency } } : {}),
          },
        ],
      }));
      const digest = createHash('sha256').update(JSON.stringify(requests)).digest('hex').slice(0, 16);
      const out = await runLogged(
        { channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory', entityType: 'ebay_listing', entityId: listingId, operation: 'bulkUpdatePriceQuantity', key: `stock:${listingId}:${digest}:${now.getTime()}:${i}`, request: { reason, requests } },
        () => ebay.bulkUpdatePriceQuantity(ctx, requests),
      );
      calls++;
      if (out.status !== 'succeeded') continue;
      const failed = new Set(out.result.filter((r) => r.statusCode !== undefined && r.statusCode >= 300).map((r) => r.sku));
      const problems = out.result.filter((r) => r.statusCode !== undefined && r.statusCode >= 300).map((r) => `${r.sku}: ${r.errors?.[0]?.message ?? `HTTP ${r.statusCode}`}`);
      for (const u of batch) {
        if (failed.has(u.item.sku)) continue;
        await db
          .update(ebayListingItems)
          .set({
            ...(u.qty !== null ? { lastPushedQty: u.qty } : {}),
            ...(u.price !== null ? { lastPushedPrice: u.price } : {}),
            lastPushedAt: now,
            // A mark made after this call began (a later sale) stays for the next pass.
            pushRequestedAt: sql`CASE WHEN ${ebayListingItems.pushRequestedAt} > ${startedAt} THEN ${ebayListingItems.pushRequestedAt} ELSE NULL END`,
            updatedAt: now,
          })
          .where(eq(ebayListingItems.id, u.item.itemId));
        sent++;
      }
      // Each variation updated counts against its listing (SPEC § Staying inside
      // eBay's revision limit); the counter resets with the site's day.
      const counted = Math.max(1, batch.length - failed.size);
      await db
        .update(ebayListings)
        .set({
          revisionsToday: sql`case when ${ebayListings.revisionsDay} = ${today} then ${ebayListings.revisionsToday} + ${counted} else ${counted} end`,
          revisionsDay: today,
          lastError: problems.length ? problems.join('; ').slice(0, 2000) : null,
          updatedAt: now,
        })
        .where(eq(ebayListings.id, listingId));
    }
    await refreshListingStatus(listingId, now);
  }
  return { calls, sent };
}

/** Active ↔ Out of stock from the quantities last pushed. */
export async function refreshListingStatus(listingId: string, now: Date = new Date()): Promise<void> {
  const db = getDb();
  const [l] = await db.select().from(ebayListings).where(eq(ebayListings.id, listingId));
  if (!l || (l.status !== 'active' && l.status !== 'out_of_stock')) return;
  const [sum] = await db
    .select({ qty: sql<number>`coalesce(sum(${ebayListingItems.lastPushedQty}), 0)::int` })
    .from(ebayListingItems)
    .where(and(eq(ebayListingItems.listingId, listingId), eq(ebayListingItems.state, 'active')));
  const to: ListingState = Number(sum?.qty ?? 0) > 0 ? 'active' : 'out_of_stock';
  if (to === l.status || !canTransition(l.status as ListingState, to)) return;
  await db
    .update(ebayListings)
    .set({ status: to, outOfStockSince: to === 'out_of_stock' ? (l.outOfStockSince ?? now) : null, updatedAt: now })
    .where(eq(ebayListings.id, listingId));
}

/** Marks the live items of these products for the next push pass. */
export async function markForPush(productIds: string[]): Promise<number> {
  if (productIds.length === 0) return 0;
  const db = getDb();
  let n = 0;
  for (let i = 0; i < productIds.length; i += CHUNK) {
    const rows = await db
      .update(ebayListingItems)
      .set({ pushRequestedAt: sql`clock_timestamp()` })
      .where(and(inArray(ebayListingItems.productId, productIds.slice(i, i + CHUNK)), eq(ebayListingItems.state, 'active')))
      .returning({ id: ebayListingItems.id });
    n += rows.length;
  }
  return n;
}

/**
 * Runs `fn` holding the channel's stock lock: push passes, reconciles and drift
 * corrections for one channel run one after another, never at the same time.
 * Waiting (not skipping) means a mark made while another pass runs is never
 * lost; a burst still becomes one call, because later passes find nothing left.
 */
async function withChannelLock<T>(channelId: string, fn: () => Promise<T>): Promise<T> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ebay-stock:${channelId}`}))`);
    return fn();
  });
}

function refusal(err: unknown): string | null {
  return err instanceof EbayOutboundRefusedError ? err.reason : null;
}

/** The immediate push: every marked SKU whose quantity fell. Increases wait for the reconcile. */
/** The database's clock, which stamps the marks (so app and database clocks are never compared). */
async function dbClock(): Promise<string> {
  const res = await getDb().execute(sql`select clock_timestamp()::text as t`);
  return (res.rows as Array<{ t: string }>)[0]!.t;
}

export async function processPushes(channelId: string): Promise<PushResult> {
  const ch = await loadEbayChannel(channelId);
  try {
    outboundMode('stock', ch);
  } catch (err) {
    const why = refusal(err);
    if (why) return { refused: why, calls: 0, skusSent: 0, waitingForTomorrow: 0 };
    throw err;
  }
  const ctx = callContext(ch);
  const result: PushResult = { calls: 0, skusSent: 0, waitingForTomorrow: 0 };
  const ran = await withChannelLock(channelId, async () => {
    for (let pass = 0; pass < 10; pass++) {
      const passStart = await dbClock();
      const items = await loadLiveItems(channelId, { markedOnly: true, limit: 500 });
      if (items.length === 0) break;
      const targets = await targetsFor(ch, items);
      const { updates } = planUpdates(items, targets, { decreasesOnly: true, softLimit: ch.settings.revisionSoftLimit, today: siteDay(new Date(), ch.profile.timeZone) });
      if (updates.length) {
        const sent = await sendUpdates(ch, ctx, updates, 'stock fell');
        result.calls += sent.calls;
        result.skusSent += sent.sent;
      }
      // Everything looked at is done: increases travel with the reconcile.
      await getDb()
        .update(ebayListingItems)
        .set({ pushRequestedAt: null })
        // Only marks this pass saw: one made since (a later sale) waits for the next pass.
        .where(and(inArray(ebayListingItems.id, items.map((i) => i.itemId)), sql`${ebayListingItems.pushRequestedAt} <= ${passStart}`));
    }
    return true;
  }).catch((err) => {
    if (err instanceof EbayRateLimitError) {
      result.rateLimitedUntil = err.resetAt.toISOString();
      return true;
    }
    throw err;
  });
  void ran;
  return result;
}

/** The hourly reconcile, or "Sync now" for some listings or products: every difference, both ways. */
export async function reconcile(channelId: string, filter: { productIds?: string[]; listingIds?: string[] } = {}): Promise<PushResult & { looked: number }> {
  const ch = await loadEbayChannel(channelId);
  try {
    outboundMode('stock', ch);
  } catch (err) {
    const why = refusal(err);
    if (why) return { refused: why, calls: 0, skusSent: 0, waitingForTomorrow: 0, looked: 0 };
    throw err;
  }
  const ctx = callContext(ch);
  return withChannelLock(channelId, () => reconcileLocked(ch, ctx, filter));
}

async function reconcileLocked(ch: EbayChannel, ctx: EbayCallContext, filter: { productIds?: string[]; listingIds?: string[] }): Promise<PushResult & { looked: number }> {
  const items = await loadLiveItems(ch.channel.id, filter);
  const out: PushResult & { looked: number } = { calls: 0, skusSent: 0, waitingForTomorrow: 0, looked: items.length };
  try {
    for (let i = 0; i < items.length; i += 1000) {
      const chunk = items.slice(i, i + 1000);
      const targets = await targetsFor(ch, chunk);
      const { updates, waiting } = planUpdates(chunk, targets, { decreasesOnly: false, softLimit: ch.settings.revisionSoftLimit, today: siteDay(new Date(), ch.profile.timeZone) });
      out.waitingForTomorrow += waiting;
      if (updates.length) {
        const sent = await sendUpdates(ch, ctx, updates, 'reconcile');
        out.calls += sent.calls;
        out.skusSent += sent.sent;
      }
      for (const l of new Set(chunk.map((c) => c.listingId))) await refreshListingStatus(l);
    }
  } catch (err) {
    if (err instanceof EbayRateLimitError) return { ...out, rateLimitedUntil: err.resetAt.toISOString() };
    throw err;
  }
  return out;
}

export async function runStockSync(): Promise<Array<{ channelId: string } & PushResult & { looked: number }>> {
  const out = [];
  for (const ch of await listEbayChannels()) {
    if (!ch.account || ch.account.status !== 'connected') continue;
    out.push({ channelId: ch.channel.id, ...(await reconcile(ch.channel.id)) });
  }
  return out;
}

/** The `ebay-stock-push` job for one `stock.level_changed` event. */
export async function handleStockLevelChanged(payload: { productIds?: string[]; reason?: string }): Promise<void> {
  const ids = payload.productIds ?? [];
  if (ids.length === 0) return;
  if ((await markForPush(ids)) === 0) return; // nothing of these is on eBay
  for (const ch of await listEbayChannels()) {
    if (!ch.account || ch.account.status !== 'connected') continue;
    await processPushes(ch.channel.id);
    // A supplier poll also queues the reconcile for its SKUs (increases and prices).
    if (payload.reason === 'supplier_poll') await reconcile(ch.channel.id, { productIds: ids });
  }
}

// ---------------------------------------------------------------------------
// Nightly drift check
// ---------------------------------------------------------------------------

export interface DriftDifference {
  sku: string;
  field: 'quantity' | 'price' | 'missing' | 'ended';
  ebay: string | number | null;
  ours: string | number | null;
}

export interface DriftReport {
  at: string;
  checked: number;
  differences: DriftDifference[];
  corrected: number;
  refused?: string;
}

export async function driftCheck(channelId: string): Promise<DriftReport> {
  const ch = await loadEbayChannel(channelId);
  const at = new Date().toISOString();
  try {
    outboundMode('stock', ch);
  } catch (err) {
    const why = refusal(err);
    if (why) return { at, checked: 0, differences: [], corrected: 0, refused: why };
    throw err;
  }
  const ctx = callContext(ch);
  const ebay = getEbay(getEbayTokens()).listing;
  const items = await loadLiveItems(channelId);
  const bySku = new Map(items.map((i) => [i.sku, i]));
  // Quantities: eBay's inventory items, in pages.
  const ebayQty = new Map<string, number>();
  for (let offset = 0; ; offset += 100) {
    const page = await ebay.getInventoryItems(ctx, { limit: 100, offset });
    for (const it of page.inventoryItems ?? []) if (bySku.has(it.sku)) ebayQty.set(it.sku, it.availability?.shipToLocationAvailability?.quantity ?? 0);
    if (!page.inventoryItems?.length || offset + 100 >= (page.total ?? 0)) break;
  }
  const targets = await targetsFor(ch, items);
  const differences: DriftDifference[] = [];
  const corrections: PlannedUpdate[] = [];
  for (const item of items) {
    const t = targets.get(item.productId);
    if (!t) continue;
    const q = ebayQty.get(item.sku);
    let qty: number | null = null;
    let price: string | null = null;
    if (q === undefined) {
      differences.push({ sku: item.sku, field: 'missing', ebay: null, ours: t.qty });
      continue;
    }
    if (q !== t.qty) {
      differences.push({ sku: item.sku, field: 'quantity', ebay: q, ours: t.qty });
      qty = t.qty;
    }
    const offer = (await ebay.getOffers(ctx, item.sku)).find((o) => o.offerId === item.offerId);
    // SPEC alert: a listing ended or blocked by eBay (not by us).
    const listingStatus = offer?.listing?.listingStatus ?? null;
    if (offer && (offer.status === 'UNPUBLISHED' || (listingStatus && ENDED_ON_EBAY.includes(listingStatus)))) {
      differences.push({ sku: item.sku, field: 'ended', ebay: listingStatus ?? offer.status ?? null, ours: t.qty });
      await raiseAlert({
        kind: 'listing_ended_by_ebay',
        causeKey: `listing_ended_by_ebay:${item.listingId}`,
        severity: 'urgent',
        channelId,
        entityType: 'ebay_listing',
        entityId: item.listingId,
        message: `eBay shows the listing for SKU ${item.sku} as ${listingStatus ?? offer.status}, but we have it live${listingStatus === 'EBAY_ENDED' ? ' (eBay ended it: check Seller Hub for a policy notice)' : ''}. Check it on eBay, then Sync now on the Listings screen.`,
        details: { sku: item.sku, listingStatus, offerStatus: offer.status ?? null },
      });
      continue;
    }
    const ebayPrice = offer?.pricingSummary?.price?.value ?? null;
    if (t.price !== null && ebayPrice !== null && Number(ebayPrice).toFixed(2) !== t.price) {
      differences.push({ sku: item.sku, field: 'price', ebay: ebayPrice, ours: t.price });
      price = t.price;
    }
    if (qty !== null || price !== null) corrections.push({ item: { ...item, lastPushedQty: q }, qty, price });
  }
  // Reading eBay back can take a while: correct under the channel lock, with
  // our figures read again now, so a sale in the meantime is not undone.
  const sent = corrections.length
    ? await withChannelLock(channelId, async () => {
        const fresh = await targetsFor(ch, corrections.map((c) => c.item));
        const now: PlannedUpdate[] = [];
        for (const c of corrections) {
          const t = fresh.get(c.item.productId);
          if (!t) continue;
          const qty = t.qty !== c.item.lastPushedQty ? t.qty : null;
          const price = c.price !== null && t.price !== null ? t.price : null;
          if (qty !== null || price !== null) now.push({ item: c.item, qty, price });
        }
        return now.length ? sendUpdates(ch, ctx, now, 'drift correction') : { calls: 0, sent: 0 };
      })
    : { calls: 0, sent: 0 };
  const report: DriftReport = { at, checked: items.length, differences: differences.slice(0, 200), corrected: sent.sent };
  await patchChannelConfig(channelId, { driftReport: report });
  if (differences.length) {
    await raiseAlert({
      kind: 'drift_found',
      causeKey: `drift_found:${channelId}:${at.slice(0, 10)}`,
      channelId,
      message: `The nightly check found ${differences.length} difference${differences.length === 1 ? '' : 's'} between eBay and our stock or prices on ${ch.channel.displayName}; ${sent.sent} corrected.`,
      details: { differences: differences.slice(0, 20) },
    });
  } else {
    await resolveAlert(`drift_found:${channelId}:${at.slice(0, 10)}`);
  }
  return report;
}

/**
 * Decision B30: an eBay buyer whose account-deletion notice has been received
 * is anonymised once their newest order is older than the retention period.
 */
/** eBay listing states that mean the listing is not live, though we think it is. */
const ENDED_ON_EBAY = ['ENDED', 'EBAY_ENDED', 'INACTIVE', 'NOT_LISTED'];

export async function anonymiseDeletedBuyers(now: Date = new Date()): Promise<number> {
  const db = getDb();
  const days = getEnv().EBAY_DELETION_RETENTION_DAYS;
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const flagged = await db
    .select({ id: customers.id, entries: customers.marketplaceUsernames })
    .from(customers)
    .where(sql`exists (select 1 from jsonb_array_elements(${customers.marketplaceUsernames}) e where e->>'marketplace' = 'ebay' and e ? 'deletionRequestedAt' and not e ? 'anonymisedAt')`);
  let n = 0;
  for (const c of flagged) {
    const [latest] = await db.select({ d: sql<string | null>`max(${customerOrders.orderDate})` }).from(customerOrders).where(eq(customerOrders.customerId, c.id));
    if (latest?.d && new Date(latest.d) > cutoff) continue;
    const stamp = now.toISOString();
    await db
      .update(customers)
      .set({
        name: 'Anonymised eBay buyer',
        shortName: null,
        email: null,
        marketplaceUsernames: c.entries.map((e) => (e.marketplace === 'ebay' && e.deletionRequestedAt ? { marketplace: 'ebay', username: 'deleted', deletionRequestedAt: e.deletionRequestedAt, anonymisedAt: stamp } : e)),
        updatedAt: now,
      })
      .where(eq(customers.id, c.id));
    n++;
  }
  return n;
}

export async function runDriftCheck(): Promise<DriftReport[]> {
  const out: DriftReport[] = [];
  for (const ch of await listEbayChannels()) {
    if (!ch.account || ch.account.status !== 'connected') continue;
    out.push(await driftCheck(ch.channel.id));
  }
  await anonymiseDeletedBuyers();
  return out;
}
