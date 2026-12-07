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
import { decideGroup, type PartPlan } from './group-engine.js';
import { loadGroupInputs } from './group-facts.js';
import { runLogged } from './sync-log.js';
import { ebaySkuFor } from './site-profile.js';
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

/** Whether any publish call was made for this listing (so eBay may hold it even if we have no listing id). */
async function publishWasAttempted(listingId: string): Promise<boolean> {
  const rows = await getDb().execute(sql`SELECT 1 FROM ebay_sync_log WHERE entity_type = 'ebay_listing' AND entity_id = ${listingId} AND operation LIKE 'publishOffer%' AND status <> 'dry_run' LIMIT 1`);
  return rows.rows.length > 0;
}

async function skuForProduct(productId: string, ch: EbayChannel): Promise<string | null> {
  const [p] = await getDb().select({ stockCode: products.stockCode }).from(products).where(eq(products.id, productId));
  return p?.stockCode ? ebaySkuFor(p.stockCode, ch.profile) : null;
}

async function findOffer(listing: EbayListingPort, ctx: EbayCallContext, sku: string): Promise<EbayOffer | undefined> {
  return (await listing.getOffers(ctx, sku)).find((o) => o.marketplaceId === ctx.marketplaceId);
}

/** Creates or updates the inventory item and offer for one SKU, and returns the offer id. */
export async function upsertItemAndOffer(
  ch: EbayChannel,
  ctx: EbayCallContext,
  mode: GuardMode,
  /** `rev`: the listing's last publication, so content sent back to an earlier version gets new keys. */
  entity: { type: string; id: string; rev?: string },
  c: Pick<ListingContent, 'sku' | 'inventoryItem' | 'offer' | 'hash' | 'quantity'>,
  knownOfferId: string | null,
): Promise<{ offerId: string | null; dryRun: boolean }> {
  const listing = getEbay(getEbayTokens()).listing;
  const log = (operation: string, key: string, request: unknown) => ({ channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory' as const, entityType: entity.type, entityId: entity.id, operation, key, request });

  const item = await runLogged(log('createOrReplaceInventoryItem', `item:${ch.channel.id}:${c.sku}:${c.hash}:${c.quantity}:${entity.rev ?? ''}`, c.inventoryItem), () => listing.createOrReplaceInventoryItem(ctx, c.sku, c.inventoryItem), {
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
    await runLogged(log('updateOffer', `offer:update:${offerId}:${c.hash}:${c.quantity}:${c.offer.pricingSummary?.price.value ?? ''}:${entity.rev ?? ''}`, c.offer), () => listing.updateOffer(ctx, offerId!, c.offer), {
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

/**
 * The part of a call's key that names the change being made. Content equal to
 * what was last published keeps its old keys (a repeated job is skipped);
 * content that differs names what it replaces and when that was published,
 * so going back to an earlier version is a new change, while a retry after an
 * unknown outcome (nothing recorded yet) keeps the same key.
 */
export function revisionKey(listing: Pick<ListingRow, 'publishedHash' | 'lastPublishedAt'>, hash: string): string {
  if (!listing.publishedHash || listing.publishedHash === hash) return '';
  return `from-${listing.publishedHash}-${listing.lastPublishedAt?.toISOString() ?? ''}`;
}

export async function publishListing(listingId: string): Promise<PublishOutcome> {
  const db = getDb();
  const [listing] = await db.select().from(ebayListings).where(eq(ebayListings.id, listingId));
  if (!listing || listing.deletedAt) return 'skipped';
  if (listing.status !== 'queued') return 'skipped';
  const ch = await loadEbayChannel(listing.channelId);
  let mode: GuardMode;
  try {
    mode = outboundMode('listing', ch);
  } catch (err) {
    if (err instanceof EbayOutboundRefusedError) return 'refused';
    throw err;
  }
  if (listing.kind === 'group') return publishGroup(listing, ch, mode);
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
      } else if (listing.productId && mode === 'live' && (await publishWasAttempted(listing.id))) {
        // A publish with an unknown outcome may have listed it without our record
        // saying so: ask eBay, and withdraw whatever is live for the SKU.
        const sku = item?.sku ?? (await skuForProduct(listing.productId, ch));
        const offer = sku ? await findOffer(ebay, ctx, sku) : undefined;
        if (offer && offer.status === 'PUBLISHED') {
          await runLogged(
            { channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory', entityType: 'ebay_listing', entityId: listing.id, operation: 'withdrawOffer', key: `withdraw:${listing.id}:${offer.offerId}:unrecorded:${listing.lastPublishedAt?.toISOString() ?? ''}`, request: { offerId: offer.offerId } },
            () => ebay.withdrawOffer(ctx, offer.offerId),
            { mode, reconcile: async () => ({ done: false }) },
          );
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
    const { offerId, dryRun } = await upsertItemAndOffer(ch, ctx, mode, { type: 'ebay_listing', id: listing.id, rev: revisionKey(listing, c.hash) }, c, item?.offerId ?? null);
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
      { channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory', entityType: 'ebay_listing', entityId: listing.id, operation: 'publishOffer', key: `publish:${offerId}:${c.hash}:${listing.endedAt?.toISOString() ?? ''}:${revisionKey(listing, c.hash)}`, request: { offerId } },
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
export function bumpRevision(listing: Pick<ListingRow, 'revisionsDay' | 'revisionsToday'>, now: Date, timeZone: string, count = 1): { revisionsDay: string; revisionsToday: number } {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return listing.revisionsDay === day ? { revisionsDay: day, revisionsToday: listing.revisionsToday + count } : { revisionsDay: day, revisionsToday: count };
}

export async function liveListingForProduct(channelId: string, productId: string): Promise<ListingRow | undefined> {
  const [row] = await getDb()
    .select()
    .from(ebayListings)
    .where(and(eq(ebayListings.channelId, channelId), eq(ebayListings.productId, productId), eq(ebayListings.kind, 'single'), isNull(ebayListings.deletedAt)));
  return row;
}

// ---------------------------------------------------------------------------
// Variation listings (section 5)
// ---------------------------------------------------------------------------

async function itemsOf(listingId: string) {
  return getDb()
    .select()
    .from(ebayListingItems)
    .where(and(eq(ebayListingItems.listingId, listingId), ne(ebayListingItems.state, 'removed')));
}

export async function publishGroup(listing: ListingRow, ch: EbayChannel, mode: GuardMode): Promise<PublishOutcome> {
  const db = getDb();
  const ctx = callContext(ch);
  const ebay = getEbay(getEbayTokens()).listing;
  const key = listing.inventoryItemGroupKey!;
  const log = (operation: string, k: string, request: unknown) => ({ channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory' as const, entityType: 'ebay_listing', entityId: listing.id, operation, key: k, request });

  try {
    if (listing.desiredState === 'ended') {
      if (listing.ebayListingId) {
        const out = await runLogged(log('withdrawOfferByInventoryItemGroup', `withdrawgroup:${listing.id}:${listing.ebayListingId}:${listing.lastPublishedAt?.toISOString() ?? ''}`, { key }), () => ebay.withdrawOfferByInventoryItemGroup(ctx, key), {
          mode,
          reconcile: async () => ({ done: false }),
        });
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
    }

    const [input] = await loadGroupInputs(ch.channel.id, [listing.groupId!], new Date());
    const engine = await loadEngineContext(ch);
    const decision = input ? decideGroup(input, engine) : null;
    const part = decision?.mode === 'group' ? decision.parts.find((p) => (p.kind === 'publish' || p.kind === 'unchanged') && p.plan.splitKey === listing.splitKey) : undefined;
    if (!part || (part.kind !== 'publish' && part.kind !== 'unchanged')) {
      const reasons = decision?.mode === 'group' ? (decision.parts.find((p) => p.kind === 'not_ready' && p.splitKey === listing.splitKey) as { reasons?: string[] } | undefined)?.reasons : undefined;
      await db
        .update(ebayListings)
        .set({ status: assertTransition('queued', 'not_ready'), notReadyReasons: reasons ?? ['no variant is ready to list'], updatedAt: new Date() })
        .where(eq(ebayListings.id, listing.id));
      return 'not_ready';
    }
    const plan: PartPlan = part.plan;
    const current = await itemsOf(listing.id);

    // 1. Every variant's inventory item and offer.
    const offers = new Map<string, string>();
    let dryRun = false;
    for (const v of plan.variants) {
      const known = current.find((i) => i.productId === v.productId)?.offerId ?? null;
      const out = await upsertItemAndOffer(ch, ctx, mode, { type: 'ebay_listing', id: listing.id, rev: revisionKey(listing, plan.hash) }, v.content, known);
      if (out.dryRun || !out.offerId) dryRun = true;
      else offers.set(v.productId, out.offerId);
    }
    // 2. Variants leaving the listing go to quantity zero first.
    const leaving = current.filter((i) => plan.removals.includes(i.productId));
    for (const i of leaving) {
      if (!i.offerId) continue;
      await runLogged(log('bulkUpdatePriceQuantity', `remove-zero:${i.id}:${plan.hash}`, { sku: i.sku, quantity: 0 }), () => ebay.bulkUpdatePriceQuantity(ctx, [{ sku: i.sku, shipToLocationAvailability: { quantity: 0 }, offers: [{ offerId: i.offerId!, availableQuantity: 0 }] }]), {
        mode,
        reconcile: async () => ({ done: false }),
      });
    }
    // 3. The group record (variants, shared and varying specifics, pictures by colour).
    const g = await runLogged(log('createOrReplaceInventoryItemGroup', `group:${key}:${plan.hash}:${revisionKey(listing, plan.hash)}`, plan.group), () => ebay.createOrReplaceInventoryItemGroup(ctx, key, plan.group), { mode, reconcile: async () => ({ done: false }) });
    if (g.status === 'dry_run' || dryRun) {
      await runLogged(log('publishOfferByInventoryItemGroup', `publishgroup:dry:${key}:${plan.hash}`, { key }), async () => null, { mode });
      await db.update(ebayListings).set({ lastError: 'Dry run: nothing was sent to eBay', updatedAt: new Date() }).where(eq(ebayListings.id, listing.id));
      return 'dry_run';
    }
    // 4. Publish by group.
    const firstSku = plan.variants[0]!.content.sku;
    const published = await runLogged<{ listingId: string }>(
      log('publishOfferByInventoryItemGroup', `publishgroup:${key}:${plan.hash}:${listing.endedAt?.toISOString() ?? ''}:${revisionKey(listing, plan.hash)}`, { key }),
      () => ebay.publishOfferByInventoryItemGroup(ctx, key),
      {
        mode,
        reconcile: async () => {
          const o = await findOffer(ebay, ctx, firstSku);
          return o?.status === 'PUBLISHED' && o.listing?.listingId && o.listing.listingStatus !== 'ENDED' ? { done: true, result: { listingId: o.listing.listingId } } : { done: false };
        },
      },
    );
    if (published.status !== 'succeeded') return 'dry_run';
    // 5. The leaving variants' offers go, now that the group no longer names them.
    for (const i of leaving) {
      if (i.offerId) {
        await runLogged(log('deleteOffer', `deleteoffer:${i.offerId}`, { offerId: i.offerId }), () => ebay.deleteOffer(ctx, i.offerId!), { mode, reconcile: async () => ({ done: false }) });
      }
    }

    const ebayListingId = published.result.listingId;
    const now = new Date();
    const status: ListingState = plan.quantity > 0 ? 'active' : 'out_of_stock';
    await db.transaction(async (tx) => {
      await tx
        .update(ebayListings)
        .set({
          status: assertTransition('queued', status),
          ebayListingId,
          publishedHash: plan.hash,
          contentHash: plan.hash,
          lastPublishedAt: now,
          lastError: null,
          errorCount: 0,
          notReadyReasons: [],
          outOfStockSince: status === 'out_of_stock' ? (listing.outOfStockSince ?? now) : null,
          endedAt: null,
          endReason: null,
          // Every variation revised counts against the listing.
          ...bumpRevision(listing, now, ch.profile.timeZone, Math.max(1, plan.variants.length + leaving.length)),
          updatedAt: now,
        })
        .where(eq(ebayListings.id, listing.id));
      for (const i of leaving) await tx.update(ebayListingItems).set({ state: 'removed', lastPushedQty: 0, updatedAt: now }).where(eq(ebayListingItems.id, i.id));
      for (const v of plan.variants) {
        const existing = current.find((i) => i.productId === v.productId);
        const values = { offerId: offers.get(v.productId)!, sku: v.content.sku, lastPushedQty: v.content.quantity, lastPushedPrice: v.content.price.toFixed(2), currency: ch.profile.currency, lastPushedAt: now, state: 'active', updatedAt: now };
        if (existing) await tx.update(ebayListingItems).set(values).where(eq(ebayListingItems.id, existing.id));
        else await tx.insert(ebayListingItems).values({ listingId: listing.id, channelId: ch.channel.id, productId: v.productId, ...values });
        await tx
          .update(products)
          .set({ marketplaceIdentifiers: sql`coalesce(${products.marketplaceIdentifiers}, '{}'::jsonb) || ${JSON.stringify({ ebayItemId: ebayListingId })}::jsonb` })
          .where(eq(products.id, v.productId));
      }
    });
    await resolveAlert(`listing_error:${listing.id}`);
    return 'published';
  } catch (err) {
    if (err instanceof EbayHttpError) {
      await markError(listing, err, null, ch);
      return 'error';
    }
    throw err;
  }
}
