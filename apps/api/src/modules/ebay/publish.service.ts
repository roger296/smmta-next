/**
 * ebay-listing-publish: carries out one listing's desired state on eBay.
 *
 *  listed: create or replace the inventory item, create or update the offer,
 *          publish it. Content is rebuilt from fresh facts; a product that is
 *          no longer ready is marked Not ready instead of being sent.
 *  ended:  withdraw the offer; the listing becomes Ended.
 *
 * Every call goes through the guard and the sync log. After an ambiguous
 * result the next attempt reads eBay first (the offer by SKU) before deciding
 * whether to create again, so a listing is never made twice. A refusal from
 * eBay marks the listing Error and alerts after three; a refused switch or
 * Pause leaves it queued.
 */
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { ebayListingItems, ebayListings, products } from '../../db/schema/index.js';
import {
  EbayHttpError,
  getEbay,
  type EbayCallContext,
  type EbayListingPort,
  type EbayOffer,
} from '../../integrations/ebay/index.js';
import { raiseAlert, resolveAlert } from './alerts.js';
import { callContext, loadEbayChannel, type EbayChannel } from './ebay-channels.js';
import { EbayOutboundRefusedError, outboundMode, type GuardMode } from './guard.js';
import { assertTransition, type ListingState } from './lifecycle.js';
import { loadEngineContext } from './listing-context.js';
import { buildSingleContent, type ListingContent } from './listing-engine.js';
import { loadProductFacts } from './listing-facts.js';
import { runLogged } from './sync-log.js';
import { getEbayTokens } from './token.service.js';

export type PublishOutcome = 'published' | 'ended' | 'not_ready' | 'dry_run' | 'refused' | 'error' | 'skipped';

type ListingRow = typeof ebayListings.$inferSelect;

/** A third refusal from eBay raises an alert. */
export const ALERT_AFTER_ERRORS = 3;

async function itemFor(listingId: string, productId: string) {
  const [row] = await getDb()
    .select()
    .from(ebayListingItems)
    .where(and(eq(ebayListingItems.listingId, listingId), eq(ebayListingItems.productId, productId), ne(ebayListingItems.state, 'removed')));
  return row;
}

async function findOffer(listing: EbayListingPort, ctx: EbayCallContext, sku: string): Promise<EbayOffer | undefined> {
  return (await listing.getOffers(ctx, sku)).find((o) => o.marketplaceId === ctx.marketplaceId);
}

/** Creates or updates the inventory item and offer for one SKU, and returns the offer id. */
export async function upsertItemAndOffer(
  ch: EbayChannel,
  ctx: EbayCallContext,
  mode: GuardMode,
  entity: { type: string; id: string },
  c: Pick<ListingContent, 'sku' | 'inventoryItem' | 'offer' | 'hash' | 'quantity'>,
  knownOfferId: string | null,
): Promise<{ offerId: string | null; dryRun: boolean }> {
  const listing = getEbay(getEbayTokens()).listing;
  const log = (operation: string, key: string, request: unknown) => ({ channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory' as const, entityType: entity.type, entityId: entity.id, operation, key, request });

  const item = await runLogged(log('createOrReplaceInventoryItem', `item:${ch.channel.id}:${c.sku}:${c.hash}:${c.quantity}`, c.inventoryItem), () => listing.createOrReplaceInventoryItem(ctx, c.sku, c.inventoryItem), {
    mode,
    // A PUT replaces the whole item: sending it again is safe.
    reconcile: async () => ({ done: false }),
  });
  if (item.status === 'dry_run') {
    await runLogged(log(knownOfferId ? 'updateOffer' : 'createOffer', `offer:${ch.channel.id}:${c.sku}:${c.hash}`, c.offer), async () => null, { mode });
    return { offerId: null, dryRun: true };
  }

  let offerId = knownOfferId;
  if (!offerId) {
    // Read first: an earlier attempt may have created it (timeout, crash).
    const existing = await findOffer(listing, ctx, c.sku);
    if (existing) offerId = existing.offerId;
  }
  if (!offerId) {
    const created = await runLogged<{ offerId: string }>(log('createOffer', `offer:create:${ch.channel.id}:${c.sku}`, c.offer), () => listing.createOffer(ctx, c.offer), {
      mode,
      reconcile: async () => {
        const found = await findOffer(listing, ctx, c.sku);
        return found ? { done: true, result: { offerId: found.offerId } } : { done: false };
      },
    });
    if (created.status !== 'succeeded') return { offerId: null, dryRun: true };
    offerId = created.result.offerId;
  } else {
    await runLogged(log('updateOffer', `offer:update:${offerId}:${c.hash}:${c.quantity}:${c.offer.pricingSummary?.price.value ?? ''}`, c.offer), () => listing.updateOffer(ctx, offerId!, c.offer), {
      mode,
      reconcile: async () => ({ done: false }),
    });
  }
  return { offerId, dryRun: false };
}

async function markError(listing: ListingRow, err: Error, hash: string | null, ch: EbayChannel): Promise<void> {
  const db = getDb();
  const from = listing.status as ListingState;
  const count = listing.errorCount + 1;
  await db
    .update(ebayListings)
    .set({ status: assertTransition(from, 'error'), lastError: err.message.slice(0, 2000), errorCount: count, contentHash: hash ?? listing.contentHash, updatedAt: new Date() })
    .where(eq(ebayListings.id, listing.id));
  if (count >= ALERT_AFTER_ERRORS) {
    await raiseAlert({
      kind: 'listing_error',
      causeKey: `listing_error:${listing.id}`,
      channelId: ch.channel.id,
      message: `eBay refused a listing ${count} times: ${err.message}`,
      entityType: 'ebay_listing',
      entityId: listing.id,
    });
  }
}

export async function publishListing(listingId: string): Promise<PublishOutcome> {
  const db = getDb();
  const [listing] = await db.select().from(ebayListings).where(eq(ebayListings.id, listingId));
  if (!listing || listing.deletedAt) return 'skipped';
  if (listing.status !== 'queued') return 'skipped';
  if (listing.kind !== 'single') return 'skipped'; // groups: publishGroup (section 5)
  const ch = await loadEbayChannel(listing.channelId);
  let mode: GuardMode;
  try {
    mode = outboundMode('listing', ch);
  } catch (err) {
    if (err instanceof EbayOutboundRefusedError) return 'refused';
    throw err;
  }
  const ctx = callContext(ch);
  const ebay = getEbay(getEbayTokens()).listing;
  const item = listing.productId ? await itemFor(listing.id, listing.productId) : undefined;

  if (listing.desiredState === 'ended') {
    try {
      if (item?.offerId && listing.ebayListingId) {
        const out = await runLogged(
          { channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory', entityType: 'ebay_listing', entityId: listing.id, operation: 'withdrawOffer', key: `withdraw:${listing.id}:${listing.ebayListingId}:${listing.lastPublishedAt?.toISOString() ?? ''}`, request: { offerId: item.offerId } },
          () => ebay.withdrawOffer(ctx, item.offerId!),
          { mode, reconcile: async () => ({ done: false }) },
        );
        if (out.status === 'dry_run') {
          await db.update(ebayListings).set({ lastError: 'Dry run: nothing was sent to eBay', updatedAt: new Date() }).where(eq(ebayListings.id, listing.id));
          return 'dry_run';
        }
      }
      await db
        .update(ebayListings)
        .set({ status: assertTransition('queued', 'ended'), endedAt: new Date(), outOfStockSince: null, lastError: null, errorCount: 0, updatedAt: new Date() })
        .where(eq(ebayListings.id, listing.id));
      await resolveAlert(`listing_error:${listing.id}`);
      return 'ended';
    } catch (err) {
      if (err instanceof EbayHttpError) {
        await markError(listing, err, null, ch);
        return 'error';
      }
      throw err;
    }
  }

  const ctxEngine = await loadEngineContext(ch);
  const facts = (await loadProductFacts(ch.channel.id, [listing.productId!])).get(listing.productId!);
  const built = facts ? buildSingleContent(facts, ctxEngine) : { content: null, reasons: ['product deleted'] };
  if (!built.content) {
    await db
      .update(ebayListings)
      .set({ status: assertTransition('queued', 'not_ready'), notReadyReasons: built.reasons, updatedAt: new Date() })
      .where(eq(ebayListings.id, listing.id));
    return 'not_ready';
  }
  const c = built.content;
  try {
    const { offerId, dryRun } = await upsertItemAndOffer(ch, ctx, mode, { type: 'ebay_listing', id: listing.id }, c, item?.offerId ?? null);
    if (dryRun || !offerId) {
      await runLogged(
        { channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory', entityType: 'ebay_listing', entityId: listing.id, operation: 'publishOffer', key: `publish:dry:${listing.id}:${c.hash}`, request: { sku: c.sku } },
        async () => null,
        { mode },
      );
      await db.update(ebayListings).set({ lastError: 'Dry run: nothing was sent to eBay', updatedAt: new Date() }).where(eq(ebayListings.id, listing.id));
      return 'dry_run';
    }
    const published = await runLogged<{ listingId: string }>(
      { channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory', entityType: 'ebay_listing', entityId: listing.id, operation: 'publishOffer', key: `publish:${offerId}:${c.hash}:${listing.endedAt?.toISOString() ?? ''}`, request: { offerId } },
      () => ebay.publishOffer(ctx, offerId),
      {
        mode,
        reconcile: async () => {
          const o = await findOffer(ebay, ctx, c.sku);
          return o?.status === 'PUBLISHED' && o.listing?.listingId && o.listing.listingStatus !== 'ENDED' ? { done: true, result: { listingId: o.listing.listingId } } : { done: false };
        },
      },
    );
    if (published.status !== 'succeeded') return 'dry_run';
    const ebayListingId = published.result.listingId;
    const now = new Date();
    const status: ListingState = c.quantity > 0 ? 'active' : 'out_of_stock';
    await db.transaction(async (tx) => {
      await tx
        .update(ebayListings)
        .set({
          status: assertTransition('queued', status),
          ebayListingId,
          publishedHash: c.hash,
          contentHash: c.hash,
          lastPublishedAt: now,
          lastError: null,
          errorCount: 0,
          notReadyReasons: [],
          outOfStockSince: status === 'out_of_stock' ? (listing.outOfStockSince ?? now) : null,
          endedAt: null,
          endReason: null,
          ...bumpRevision(listing, now, ch.profile.timeZone),
          updatedAt: now,
        })
        .where(eq(ebayListings.id, listing.id));
      if (item) {
        await tx
          .update(ebayListingItems)
          .set({ offerId, sku: c.sku, lastPushedQty: c.quantity, lastPushedPrice: c.price.toFixed(2), currency: ch.profile.currency, lastPushedAt: now, state: 'active', updatedAt: now })
          .where(eq(ebayListingItems.id, item.id));
      } else {
        await tx.insert(ebayListingItems).values({
          listingId: listing.id,
          channelId: ch.channel.id,
          productId: listing.productId!,
          sku: c.sku,
          offerId,
          lastPushedQty: c.quantity,
          lastPushedPrice: c.price.toFixed(2),
          currency: ch.profile.currency,
          lastPushedAt: now,
          state: 'active',
        });
      }
      // Kept in step for older code that reads it (SPEC § Data model).
      await tx
        .update(products)
        .set({ marketplaceIdentifiers: sql`coalesce(${products.marketplaceIdentifiers}, '{}'::jsonb) || ${JSON.stringify({ ebayItemId: ebayListingId })}::jsonb` })
        .where(eq(products.id, listing.productId!));
    });
    await resolveAlert(`listing_error:${listing.id}`);
    return 'published';
  } catch (err) {
    if (err instanceof EbayHttpError) {
      await markError(listing, err, c.hash, ch);
      return 'error';
    }
    throw err;
  }
}

/** The revision counter for the listing's calendar day in the site's time zone (section 6 enforces the limit). */
export function bumpRevision(listing: Pick<ListingRow, 'revisionsDay' | 'revisionsToday'>, now: Date, timeZone: string): { revisionsDay: string; revisionsToday: number } {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return listing.revisionsDay === day ? { revisionsDay: day, revisionsToday: listing.revisionsToday + 1 } : { revisionsDay: day, revisionsToday: 1 };
}

export async function liveListingForProduct(channelId: string, productId: string): Promise<ListingRow | undefined> {
  const [row] = await getDb()
    .select()
    .from(ebayListings)
    .where(and(eq(ebayListings.channelId, channelId), eq(ebayListings.productId, productId), eq(ebayListings.kind, 'single'), isNull(ebayListings.deletedAt)));
  return row;
}
