/**
 * Admin routes for scope, rules and listings (JWT), under /api/v1/ebay/channels/:id.
 *
 *   GET    /scope                       entries, with how many products each covers
 *   POST   /scope                       add an entry
 *   POST   /scope/preview               how many products a change would add or remove (nothing saved)
 *   PATCH  /scope/:entryId              turn on or off
 *   DELETE /scope/:entryId
 *   GET    /rules · POST /rules · PUT /rules/:ruleId · DELETE /rules/:ruleId
 *   GET    /listings?status=&q=&page=   every listing
 *   GET    /not-ready                   products that pass the rules but fail a check, by reason
 *   POST   /evaluate                    run the evaluation now
 *   GET    /products/:productId         the product page's eBay panel
 *   PUT    /products/:productId/settings  listing mode, quantity cap, stock buffer
 *   POST   /products/:productId/list-now  evaluate (rules not consulted) and publish at once
 *   POST   /products/:productId/end       set the mode to Never and end at once
 *   POST   /listings/:listingId/sync      send this listing's quantities and prices now
 *   POST   /sync                          the reconcile now, for every live listing
 *   GET    /drift                         the last nightly check's report
 *   GET    /groups/:groupId               the group page's eBay panel (mode, listings)
 *   PUT    /groups/:groupId/settings      group-level listing mode
 */
import type { FastifyInstance } from 'fastify';
import { and, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../config/database.js';
import { channelDeliveryCosts, ebayListingItems, ebayListings, productGroupChannels, productGroups, productListingSettings, products } from '../../db/schema/index.js';
import { requireAuth } from '../../shared/middleware/auth.js';
import { EbayChannelNotFoundError, listEbayChannels, loadEbayChannel } from './ebay-channels.js';
import { evaluateChannel, evaluateProducts } from './evaluate.service.js';
import { STATE_LABELS, type ListingState } from './lifecycle.js';
import { loadEngineContext } from './listing-context.js';
import { publishListing } from './publish.service.js';
import { RulesService, ScopeService, ScopeValidationError } from './scope.service.js';
import { loadLiveItems, reconcile, targetsFor } from './stock-sync.service.js';
import type { EbayChannel } from './ebay-channels.js';
import { SCOPE_LEVELS } from './scope.js';

const chParams = z.object({ id: z.string().uuid() });
const scopeBody = z.object({ level: z.enum(SCOPE_LEVELS), refId: z.string().max(200).default(''), action: z.enum(['include', 'exclude']), note: z.string().max(500).nullable().optional() });
const ruleBody = z.object({
  name: z.string().min(1).max(120),
  source: z.enum(['warehouse', 'supplier']),
  minFreeStock: z.number().int().min(0),
  maxPrice: z.number().positive().nullable().optional(),
  minPrice: z.number().min(0).nullable().optional(),
  maxSnapshotAgeHours: z.number().positive().nullable().optional(),
  storeChannelId: z.string().uuid().nullable().optional(),
  supplierId: z.string().uuid().nullable().optional(),
  categoryId: z.string().uuid().nullable().optional(),
  brand: z.string().max(120).nullable().optional(),
  isActive: z.boolean().optional(),
});

const scope = new ScopeService();
const rules = new RulesService();

async function productListing(channelId: string, productId: string) {
  const [row] = await getDb()
    .select()
    .from(ebayListings)
    .where(and(eq(ebayListings.channelId, channelId), eq(ebayListings.productId, productId), eq(ebayListings.kind, 'single'), isNull(ebayListings.deletedAt)));
  return row;
}

export async function ebayListingRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof EbayChannelNotFoundError) return reply.status(404).send({ success: false, error: err.message });
    if (err instanceof ScopeValidationError) return reply.status(400).send({ success: false, error: err.message });
    if (err instanceof z.ZodError) return reply.status(400).send({ success: false, error: 'Invalid request', details: err.flatten() });
    throw err;
  });

  // ---- Scope -------------------------------------------------------------------
  app.get('/ebay/channels/:id/scope', async (req) => {
    const { id } = chParams.parse(req.params);
    await loadEbayChannel(id);
    const [entries, coverage] = await Promise.all([scope.list(id), scope.coverage(id)]);
    return { success: true, data: entries.map((e) => ({ ...e, covers: coverage[e.id] ?? 0 })) };
  });

  app.post('/ebay/channels/:id/scope', async (req) => {
    const { id } = chParams.parse(req.params);
    await loadEbayChannel(id);
    return { success: true, data: await scope.add(id, scopeBody.parse(req.body)) };
  });

  app.post('/ebay/channels/:id/scope/preview', async (req) => {
    const { id } = chParams.parse(req.params);
    await loadEbayChannel(id);
    const body = z.object({ add: z.array(scopeBody).max(50).optional(), removeIds: z.array(z.string().uuid()).max(50).optional() }).parse(req.body ?? {});
    return { success: true, data: await scope.preview(id, body) };
  });

  app.patch('/ebay/channels/:id/scope/:entryId', async (req, reply) => {
    const { id } = chParams.parse(req.params);
    const { entryId } = z.object({ entryId: z.string().uuid() }).parse(req.params);
    const { isActive } = z.object({ isActive: z.boolean() }).parse(req.body);
    const row = await scope.setActive(id, entryId, isActive);
    if (!row) return reply.status(404).send({ success: false, error: 'Not found' });
    return { success: true, data: row };
  });

  app.delete('/ebay/channels/:id/scope/:entryId', async (req, reply) => {
    const { id } = chParams.parse(req.params);
    const { entryId } = z.object({ entryId: z.string().uuid() }).parse(req.params);
    if (!(await scope.remove(id, entryId))) return reply.status(404).send({ success: false, error: 'Not found' });
    return { success: true, data: { removed: true } };
  });

  // ---- Rules -------------------------------------------------------------------
  app.get('/ebay/channels/:id/rules', async (req) => ({ success: true, data: await rules.list(chParams.parse(req.params).id) }));
  app.post('/ebay/channels/:id/rules', async (req) => {
    const { id } = chParams.parse(req.params);
    await loadEbayChannel(id);
    return { success: true, data: await rules.save(id, ruleBody.parse(req.body)) };
  });
  app.put('/ebay/channels/:id/rules/:ruleId', async (req) => {
    const { id } = chParams.parse(req.params);
    const { ruleId } = z.object({ ruleId: z.string().uuid() }).parse(req.params);
    return { success: true, data: await rules.save(id, ruleBody.parse(req.body), ruleId) };
  });
  app.delete('/ebay/channels/:id/rules/:ruleId', async (req, reply) => {
    const { id } = chParams.parse(req.params);
    const { ruleId } = z.object({ ruleId: z.string().uuid() }).parse(req.params);
    if (!(await rules.remove(id, ruleId))) return reply.status(404).send({ success: false, error: 'Not found' });
    return { success: true, data: { removed: true } };
  });

  // ---- Listings ------------------------------------------------------------------
  const listingsQuery = z.object({ status: z.string().optional(), q: z.string().max(200).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) });
  app.get('/ebay/channels/:id/listings', async (req) => {
    const { id } = chParams.parse(req.params);
    return { success: true, ...(await listListings(id, listingsQuery.parse(req.query ?? {}))) };
  });

  // The same for the first eBay channel unless one is named (the connector's admin_ebay_listings).
  app.get('/ebay/listings', async (req) => {
    const { channelId, ...rest } = z.object({ channelId: z.string().uuid().optional() }).passthrough().parse(req.query ?? {});
    const id = channelId ?? (await listEbayChannels())[0]?.channel.id;
    if (!id) return { success: true, data: [], total: 0, page: 1, pageSize: 50 };
    return { success: true, ...(await listListings(id, listingsQuery.parse(rest))) };
  });

  // Bulk actions on selected listings: sync now, list now, end, set mode.
  app.post('/ebay/channels/:id/listings/bulk', async (req) => {
    const { id } = chParams.parse(req.params);
    const body = z
      .object({ action: z.enum(['sync', 'list-now', 'end', 'set-mode']), listingIds: z.array(z.string().uuid()).min(1).max(500), mode: z.enum(['auto', 'always', 'never']).optional() })
      .refine((b) => b.action !== 'set-mode' || !!b.mode, { message: 'set-mode needs a mode' })
      .parse(req.body ?? {});
    const ch = await loadEbayChannel(id);
    return { success: true, data: await bulkAction(ch, body.action, body.listingIds, body.mode) };
  });

  app.get('/ebay/channels/:id/not-ready', async (req) => {
    const { id } = chParams.parse(req.params);
    const rows = await getDb()
      .select({ id: ebayListings.id, productId: ebayListings.productId, name: products.name, stockCode: products.stockCode, reasons: ebayListings.notReadyReasons, status: ebayListings.status })
      .from(ebayListings)
      .leftJoin(products, eq(products.id, ebayListings.productId))
      .where(and(eq(ebayListings.channelId, id), isNull(ebayListings.deletedAt), sql`jsonb_array_length(${ebayListings.notReadyReasons}) > 0`))
      .limit(5000);
    const groups: Record<string, Array<{ productId: string | null; name: string | null; stockCode: string | null; reason: string; live: boolean }>> = {};
    for (const r of rows) {
      for (const reason of r.reasons) {
        const check = reason.split(':')[0]!.trim();
        (groups[check] ??= []).push({ productId: r.productId, name: r.name, stockCode: r.stockCode, reason, live: r.status === 'active' || r.status === 'out_of_stock' });
      }
    }
    return { success: true, data: Object.entries(groups).map(([check, items]) => ({ check, count: items.length, items: items.slice(0, 200) })).sort((a, b) => b.count - a.count) };
  });

  app.post('/ebay/channels/:id/evaluate', async (req) => {
    const { id } = chParams.parse(req.params);
    const { full } = z.object({ full: z.boolean().optional() }).parse(req.body ?? {});
    return { success: true, data: await evaluateChannel(await loadEbayChannel(id), { full }) };
  });

  // ---- The product page's eBay panel ---------------------------------------------
  const prodParams = z.object({ id: z.string().uuid(), productId: z.string().uuid() });

  app.get('/ebay/channels/:id/products/:productId', async (req) => {
    const { id, productId } = prodParams.parse(req.params);
    await loadEbayChannel(id);
    const db = getDb();
    const [settings] = await db.select().from(productListingSettings).where(and(eq(productListingSettings.productId, productId), eq(productListingSettings.channelId, id)));
    const listing = await productListing(id, productId);
    const [item] = listing ? await db.select().from(ebayListingItems).where(and(eq(ebayListingItems.listingId, listing.id), eq(ebayListingItems.productId, productId))) : [];
    return {
      success: true,
      data: {
        listingMode: settings?.listingMode ?? null,
        quantityCap: settings?.quantityCap ?? null,
        stockBuffer: settings?.stockBuffer ?? null,
        listing: listing
          ? {
              id: listing.id,
              status: listing.status,
              statusLabel: STATE_LABELS[listing.status as ListingState],
              ebayListingId: listing.ebayListingId,
              ebayUrl: listing.ebayListingId ? `${(await loadEbayChannel(id)).profile.viewItemUrlBase}${listing.ebayListingId}` : null,
              notReadyReasons: listing.notReadyReasons,
              lastError: listing.lastError,
              endReason: listing.endReason,
              quantity: item?.lastPushedQty ?? null,
              price: item?.lastPushedPrice ?? null,
              sku: item?.sku ?? null,
            }
          : null,
      },
    };
  });

  app.put('/ebay/channels/:id/products/:productId/settings', async (req) => {
    const { id, productId } = prodParams.parse(req.params);
    await loadEbayChannel(id);
    const body = z
      .object({ listingMode: z.enum(['auto', 'always', 'never']).nullable().optional(), quantityCap: z.number().int().min(0).max(10000).nullable().optional(), stockBuffer: z.number().int().min(0).max(10000).nullable().optional() })
      .parse(req.body);
    const db = getDb();
    const [p] = await db.select({ id: products.id }).from(products).where(eq(products.id, productId));
    if (!p) throw new ScopeValidationError('Unknown product');
    await db
      .insert(productListingSettings)
      .values({ productId, channelId: id, listingMode: body.listingMode ?? null, quantityCap: body.quantityCap ?? null, stockBuffer: body.stockBuffer ?? null })
      .onConflictDoUpdate({
        target: [productListingSettings.productId, productListingSettings.channelId],
        set: {
          ...(body.listingMode !== undefined ? { listingMode: body.listingMode } : {}),
          ...(body.quantityCap !== undefined ? { quantityCap: body.quantityCap } : {}),
          ...(body.stockBuffer !== undefined ? { stockBuffer: body.stockBuffer } : {}),
          deletedAt: null,
          updatedAt: new Date(),
        },
      });
    return { success: true, data: { saved: true } };
  });

  app.post('/ebay/channels/:id/products/:productId/list-now', async (req) => {
    const { id, productId } = prodParams.parse(req.params);
    const ch = await loadEbayChannel(id);
    await evaluateProducts(ch, [productId], await loadEngineContext(ch), { force: true });
    const listing = await productListing(id, productId);
    if (!listing) return { success: true, data: { outcome: 'not_listed', reason: 'not in scope, set to Never, or no stock' } };
    if (listing.status !== 'queued') return { success: true, data: { outcome: listing.status, reasons: listing.notReadyReasons } };
    return { success: true, data: { outcome: await publishListing(listing.id) } };
  });

  app.post('/ebay/channels/:id/products/:productId/end', async (req) => {
    const { id, productId } = prodParams.parse(req.params);
    const ch = await loadEbayChannel(id);
    // Ending by hand also sets Never, so the next hourly run does not list it again.
    await getDb()
      .insert(productListingSettings)
      .values({ productId, channelId: id, listingMode: 'never' })
      .onConflictDoUpdate({ target: [productListingSettings.productId, productListingSettings.channelId], set: { listingMode: 'never', deletedAt: null, updatedAt: new Date() } });
    await evaluateProducts(ch, [productId], await loadEngineContext(ch));
    const listing = await productListing(id, productId);
    if (!listing || listing.status !== 'queued') return { success: true, data: { outcome: listing?.status ?? 'not_listed' } };
    return { success: true, data: { outcome: await publishListing(listing.id) } };
  });

  // ---- The product group page's eBay panel -----------------------------------
  const groupParams = z.object({ id: z.string().uuid(), groupId: z.string().uuid() });

  app.get('/ebay/channels/:id/groups/:groupId', async (req) => {
    const { id, groupId } = groupParams.parse(req.params);
    const ch = await loadEbayChannel(id);
    const db = getDb();
    const [mode] = await db.select().from(productGroupChannels).where(and(eq(productGroupChannels.groupId, groupId), eq(productGroupChannels.channelId, id)));
    const listings = await db.select().from(ebayListings).where(and(eq(ebayListings.channelId, id), eq(ebayListings.groupId, groupId), eq(ebayListings.kind, 'group'), isNull(ebayListings.deletedAt)));
    const items = listings.length ? await db.select({ listingId: ebayListingItems.listingId, n: sql<number>`count(*)::int`, qty: sql<number>`coalesce(sum(${ebayListingItems.lastPushedQty}),0)::int` }).from(ebayListingItems).where(and(inArray(ebayListingItems.listingId, listings.map((l) => l.id)), sql`${ebayListingItems.state} <> 'removed'`)).groupBy(ebayListingItems.listingId) : [];
    return {
      success: true,
      data: {
        listingMode: mode?.listingMode ?? 'auto',
        listings: listings.map((l) => ({
          id: l.id,
          part: l.splitKey || null,
          status: l.status,
          statusLabel: STATE_LABELS[l.status as ListingState],
          ebayListingId: l.ebayListingId,
          ebayUrl: l.ebayListingId ? `${ch.profile.viewItemUrlBase}${l.ebayListingId}` : null,
          variations: Number(items.find((i) => i.listingId === l.id)?.n ?? 0),
          quantity: Number(items.find((i) => i.listingId === l.id)?.qty ?? 0),
          notReadyReasons: l.notReadyReasons,
          lastError: l.lastError,
        })),
      },
    };
  });

  app.put('/ebay/channels/:id/groups/:groupId/settings', async (req) => {
    const { id, groupId } = groupParams.parse(req.params);
    await loadEbayChannel(id);
    const { listingMode } = z.object({ listingMode: z.enum(['auto', 'always', 'never']) }).parse(req.body);
    const [g] = await getDb().select({ id: productGroups.id }).from(productGroups).where(eq(productGroups.id, groupId));
    if (!g) throw new ScopeValidationError('Unknown product group');
    await getDb()
      .insert(productGroupChannels)
      .values({ groupId, channelId: id, listingMode })
      .onConflictDoUpdate({ target: [productGroupChannels.groupId, productGroupChannels.channelId], set: { listingMode, deletedAt: null, updatedAt: new Date() } });
    return { success: true, data: { listingMode } };
  });

  // ---- Sync now and the drift report ------------------------------------------
  app.post('/ebay/channels/:id/listings/:listingId/sync', async (req) => {
    const { id } = chParams.parse(req.params);
    const { listingId } = z.object({ listingId: z.string().uuid() }).parse(req.params);
    return { success: true, data: await reconcile(id, { listingIds: [listingId] }) };
  });

  app.post('/ebay/channels/:id/sync', async (req) => {
    const { id } = chParams.parse(req.params);
    return { success: true, data: await reconcile(id) };
  });

  app.get('/ebay/channels/:id/drift', async (req) => {
    const ch = await loadEbayChannel(chParams.parse(req.params).id);
    return { success: true, data: (ch.channel.config?.driftReport as object | undefined) ?? null };
  });
}

/** What eBay would be shown now for each listing (sum over its live items). */
async function ourQuantities(ch: EbayChannel, listingIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (listingIds.length === 0) return out;
  const items = await loadLiveItems(ch.channel.id, { listingIds });
  const targets = await targetsFor(ch, items);
  for (const it of items) {
    const t = targets.get(it.productId);
    if (t) out.set(it.listingId, (out.get(it.listingId) ?? 0) + t.qty);
  }
  return out;
}

export type BulkResult = { action: string; listings: number; products: number; synced?: number; published: number; outcomes: Record<string, number> };

/** Bulk actions from the Listings screen. Ending and modes are stored on the product (or group), so the hourly run keeps them. */
export async function bulkAction(ch: EbayChannel, action: 'sync' | 'list-now' | 'end' | 'set-mode', listingIds: string[], mode?: 'auto' | 'always' | 'never'): Promise<BulkResult> {
  const db = getDb();
  const id = ch.channel.id;
  const rows = await db.select().from(ebayListings).where(and(eq(ebayListings.channelId, id), inArray(ebayListings.id, listingIds)));
  const out: BulkResult = { action, listings: rows.length, products: 0, published: 0, outcomes: {} };
  if (action === 'sync') {
    const res = await reconcile(id, { listingIds: rows.map((r) => r.id) });
    out.synced = res.skusSent;
    return out;
  }
  const setMode = action === 'end' ? 'never' : action === 'set-mode' ? mode! : null;
  const productIds = new Set<string>();
  for (const l of rows) {
    if (l.kind === 'group' && l.groupId) {
      if (setMode) {
        await db
          .insert(productGroupChannels)
          .values({ groupId: l.groupId, channelId: id, listingMode: setMode })
          .onConflictDoUpdate({ target: [productGroupChannels.groupId, productGroupChannels.channelId], set: { listingMode: setMode, deletedAt: null, updatedAt: new Date() } });
      }
      for (const m of await db.select({ id: products.id }).from(products).where(and(eq(products.groupId, l.groupId), isNull(products.deletedAt)))) productIds.add(m.id);
    } else if (l.productId) {
      if (setMode) {
        await db
          .insert(productListingSettings)
          .values({ productId: l.productId, channelId: id, listingMode: setMode })
          .onConflictDoUpdate({ target: [productListingSettings.productId, productListingSettings.channelId], set: { listingMode: setMode, deletedAt: null, updatedAt: new Date() } });
      }
      productIds.add(l.productId);
    }
  }
  out.products = productIds.size;
  if (productIds.size === 0) return out;
  // List now skips the rules (scope, Never, stock and readiness still apply), as on the product page.
  const { queued } = await evaluateProducts(ch, [...productIds], await loadEngineContext(ch), action === 'list-now' ? { force: true } : {});
  // Set mode only records the choice; the hourly run publishes. The others act now.
  if (action !== 'set-mode') {
    for (const listingId of queued) {
      const outcome = await publishListing(listingId);
      out.outcomes[outcome] = (out.outcomes[outcome] ?? 0) + 1;
      if (outcome === 'published' || outcome === 'ended') out.published++;
    }
  }
  return out;
}

/** One page of a channel's listings, with our quantity beside the last one sent to eBay. */
export async function listListings(id: string, q: { status?: string; q?: string; page: number; pageSize: number }) {
  const db = getDb();
  const where = and(
    eq(ebayListings.channelId, id),
    isNull(ebayListings.deletedAt),
    q.status ? inArray(ebayListings.status, q.status.split(',')) : undefined,
    q.q ? or(ilike(products.name, `%${q.q}%`), ilike(products.stockCode, `%${q.q}%`), eq(ebayListings.ebayListingId, q.q)) : undefined,
  );
  const rows = await db
    .select({
      id: ebayListings.id,
      kind: ebayListings.kind,
      productId: ebayListings.productId,
      groupId: ebayListings.groupId,
      name: products.name,
      stockCode: products.stockCode,
      status: ebayListings.status,
      ebayListingId: ebayListings.ebayListingId,
      lastError: ebayListings.lastError,
      lastPublishedAt: ebayListings.lastPublishedAt,
      deliveryCostId: ebayListings.deliveryCostId,
      revisionsToday: ebayListings.revisionsToday,
      notReadyReasons: ebayListings.notReadyReasons,
      endReason: ebayListings.endReason,
      quantity: sql<number | null>`(select sum(${ebayListingItems.lastPushedQty})::int from ${ebayListingItems} where ${ebayListingItems.listingId} = ${ebayListings.id} and ${ebayListingItems.state} <> 'removed')`,
      price: sql<string | null>`(select min(${ebayListingItems.lastPushedPrice})::text from ${ebayListingItems} where ${ebayListingItems.listingId} = ${ebayListings.id} and ${ebayListingItems.state} <> 'removed')`,
      lastSync: sql<string | null>`(select max(${ebayListingItems.lastPushedAt}) from ${ebayListingItems} where ${ebayListingItems.listingId} = ${ebayListings.id})`,
      deliveryCost: channelDeliveryCosts.cost,
    })
    .from(ebayListings)
    .leftJoin(products, eq(products.id, ebayListings.productId))
    .leftJoin(channelDeliveryCosts, eq(channelDeliveryCosts.id, ebayListings.deliveryCostId))
    .where(where)
    .orderBy(desc(ebayListings.updatedAt))
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize);
  const [total] = await db.select({ n: sql<number>`count(*)::int` }).from(ebayListings).leftJoin(products, eq(products.id, ebayListings.productId)).where(where);
  const ch = await loadEbayChannel(id);
  const ours = await ourQuantities(ch, rows.map((r) => r.id));
  return {
    data: rows.map((r) => ({ ...r, ourQuantity: ours.get(r.id) ?? null, statusLabel: STATE_LABELS[r.status as ListingState] ?? r.status, ebayUrl: r.ebayListingId ? `${ch.profile.viewItemUrlBase}${r.ebayListingId}` : null })),
    total: Number(total?.n ?? 0),
    page: q.page,
    pageSize: q.pageSize,
  };
}
