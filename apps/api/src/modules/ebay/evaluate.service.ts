/**
 * ebay-listing-evaluate (hourly at five past; a full pass nightly). Decides
 * for every product in scope whether it should be listed and queues the
 * publish work. It makes no eBay call itself.
 *
 * Incremental: only products whose stock, price, scope, mode or content
 * changed since the last run (plus live listings that might reach the 30-day
 * out-of-stock end). A change to scope, rules, a category map or a delivery
 * cost makes the run a full pass, as does the nightly hour and the first run.
 */
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import {
  channelDeliveryCosts,
  channelListingRules,
  channelListingScopes,
  ebayCategoryMap,
  ebayListings,
  productChannels,
  productGroupChannels,
  productListingSettings,
  products,
  stockItems,
  supplierProducts,
} from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { emitDomainEvent } from '../../shared/events/index.js';
import { listEbayChannels, loadEbayChannel, patchChannelConfig, type EbayChannel } from './ebay-channels.js';
import { outboundAllowed } from './guard.js';
import { assertTransition, type ListingState } from './lifecycle.js';
import { loadEngineContext } from './listing-context.js';
import { decideSingle, type DecideOptions, type Decision, type EngineContext, type ExistingListing } from './listing-engine.js';
import { CHUNK, loadProductFacts } from './listing-facts.js';
import { loadScopeFacts } from './scope.service.js';
import { decideGroup, groupItemKey, type PartDecision } from './group-engine.js';
import { groupIdsOf, loadGroupInputs } from './group-facts.js';
import { resolveScope } from './scope.js';

export type ListingRow = typeof ebayListings.$inferSelect;

export interface EvaluateReport {
  channelId: string;
  full: boolean;
  looked: number;
  queued: number;
  ended: number;
  notReady: number;
  ms: number;
}

/** The UK hour (site time zone) at which the nightly full pass runs. */
export const FULL_PASS_HOUR = 2;

function localHour(now: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat('en', { hour: 'numeric', hourCycle: 'h23', timeZone }).format(now));
}

async function configChangedSince(channelId: string, since: Date): Promise<boolean> {
  const db = getDb();
  const checks = await Promise.all([
    db.select({ n: sql<number>`count(*)::int` }).from(channelListingScopes).where(and(eq(channelListingScopes.channelId, channelId), gt(channelListingScopes.updatedAt, since))),
    db.select({ n: sql<number>`count(*)::int` }).from(channelListingRules).where(and(eq(channelListingRules.channelId, channelId), gt(channelListingRules.updatedAt, since))),
    db.select({ n: sql<number>`count(*)::int` }).from(ebayCategoryMap).where(and(eq(ebayCategoryMap.channelId, channelId), gt(ebayCategoryMap.updatedAt, since))),
    db.select({ n: sql<number>`count(*)::int` }).from(channelDeliveryCosts).where(and(eq(channelDeliveryCosts.channelId, channelId), gt(channelDeliveryCosts.updatedAt, since))),
  ]);
  return checks.some(([r]) => Number(r?.n ?? 0) > 0);
}

/** Products whose stock, price, mode or content changed since `since`. */
export async function changedProductIds(channelId: string, since: Date): Promise<string[]> {
  const db = getDb();
  const sets = await Promise.all([
    db.select({ id: products.id }).from(products).where(gt(products.updatedAt, since)),
    db.selectDistinct({ id: stockItems.productId }).from(stockItems).where(gt(stockItems.updatedAt, since)),
    db.selectDistinct({ id: supplierProducts.productId }).from(supplierProducts).where(or(gt(supplierProducts.updatedAt, since), gt(supplierProducts.lastPolledAt, since))),
    db.selectDistinct({ id: productChannels.productId }).from(productChannels).where(gt(productChannels.updatedAt, since)),
    db.selectDistinct({ id: productListingSettings.productId }).from(productListingSettings).where(and(eq(productListingSettings.channelId, channelId), gt(productListingSettings.updatedAt, since))),
    db
      .selectDistinct({ id: products.id })
      .from(products)
      .innerJoin(productGroupChannels, eq(productGroupChannels.groupId, products.groupId))
      .where(and(eq(productGroupChannels.channelId, channelId), gt(productGroupChannels.updatedAt, since))),
  ]);
  return [...new Set(sets.flat().map((r) => r.id).filter((x): x is string => !!x))];
}

async function existingSingles(channelId: string, productIds: string[]): Promise<Map<string, ListingRow>> {
  const db = getDb();
  const out = new Map<string, ListingRow>();
  for (let i = 0; i < productIds.length; i += CHUNK) {
    const rows = await db
      .select()
      .from(ebayListings)
      .where(and(eq(ebayListings.channelId, channelId), eq(ebayListings.kind, 'single'), isNull(ebayListings.deletedAt), inArray(ebayListings.productId, productIds.slice(i, i + CHUNK))));
    for (const r of rows) out.set(r.productId!, r);
  }
  return out;
}

function toExisting(r: ListingRow | undefined): ExistingListing | undefined {
  if (!r) return undefined;
  return {
    id: r.id,
    status: r.status as ListingState,
    desiredState: r.desiredState as 'listed' | 'ended',
    ebayListingId: r.ebayListingId,
    publishedHash: r.publishedHash,
    contentHash: r.contentHash,
    outOfStockSince: r.outOfStockSince,
  };
}

/** Writes one decision. Returns the listing id when publish work should be queued. */
export async function applyDecision(ch: EbayChannel, productId: string, existing: ListingRow | undefined, d: Decision, now: Date): Promise<{ queue: string | null; counted: 'queued' | 'ended' | 'not_ready' | null }> {
  const db = getDb();
  const from = (existing?.status ?? 'not_eligible') as ListingState;
  const base = { lastEvaluatedAt: now, updatedAt: now };
  switch (d.kind) {
    case 'none':
      if (existing) await db.update(ebayListings).set(base).where(eq(ebayListings.id, existing.id));
      return { queue: null, counted: null };
    case 'not_eligible':
      assertTransition(from, 'not_eligible');
      await db.update(ebayListings).set({ ...base, status: 'not_eligible', notReadyReasons: [], endReason: d.reason }).where(eq(ebayListings.id, existing!.id));
      return { queue: null, counted: null };
    case 'end':
      assertTransition(from, 'queued');
      await db.update(ebayListings).set({ ...base, status: 'queued', desiredState: 'ended', endReason: d.reason }).where(eq(ebayListings.id, existing!.id));
      return { queue: existing!.id, counted: 'ended' };
    case 'not_ready': {
      const reasons = d.reasons;
      if (d.keepLive && existing) {
        await db.update(ebayListings).set({ ...base, notReadyReasons: reasons }).where(eq(ebayListings.id, existing.id));
        return { queue: null, counted: 'not_ready' };
      }
      if (existing) {
        assertTransition(from, 'not_ready');
        await db.update(ebayListings).set({ ...base, status: 'not_ready', desiredState: 'listed', notReadyReasons: reasons }).where(eq(ebayListings.id, existing.id));
      } else {
        await db.insert(ebayListings).values({ companyId: getSingletonCompanyId(), channelId: ch.channel.id, kind: 'single', productId, status: 'not_ready', notReadyReasons: reasons, lastEvaluatedAt: now }).onConflictDoNothing();
      }
      return { queue: null, counted: 'not_ready' };
    }
    case 'publish': {
      const c = d.content;
      const values = { ...base, status: 'queued', desiredState: 'listed', contentHash: c.hash, deliveryCostId: c.deliveryCostId, ebayCategoryId: c.ebayCategoryId, notReadyReasons: [], endReason: null };
      if (existing) {
        assertTransition(from, 'queued');
        await db.update(ebayListings).set(values).where(eq(ebayListings.id, existing.id));
        return { queue: existing.id, counted: 'queued' };
      }
      const [row] = await db
        .insert(ebayListings)
        .values({ companyId: getSingletonCompanyId(), channelId: ch.channel.id, kind: 'single', productId, ...values })
        .onConflictDoNothing()
        .returning({ id: ebayListings.id });
      return { queue: row?.id ?? null, counted: 'queued' };
    }
    case 'unchanged': {
      const to = d.status;
      assertTransition(from, to);
      await db.update(ebayListings).set({ ...base, status: to, outOfStockSince: d.outOfStockSince, notReadyReasons: [] }).where(eq(ebayListings.id, existing!.id));
      return { queue: null, counted: null };
    }
  }
}

export async function queuePublish(listingIds: string[]): Promise<void> {
  const db = getDb();
  for (const id of listingIds) {
    await db.transaction(async (tx) => {
      await emitDomainEvent(tx, { eventType: 'ebay.listing_publish_requested', aggregateType: 'ebay_listing', aggregateId: id, payload: { listingId: id } });
    });
  }
}

/** Writes one part of a group's decision. Returns the listing id when publish work should be queued. */
export async function applyGroupPart(ch: EbayChannel, groupId: string, d: PartDecision, now: Date): Promise<{ queue: string | null; counted: 'queued' | 'ended' | 'not_ready' | null }> {
  const db = getDb();
  const base = { lastEvaluatedAt: now, updatedAt: now };
  const existingId = d.kind === 'publish' || d.kind === 'unchanged' ? d.plan.listingId : d.listingId;
  const [existing] = existingId ? await db.select().from(ebayListings).where(eq(ebayListings.id, existingId)) : [];
  const from = (existing?.status ?? 'not_eligible') as ListingState;
  switch (d.kind) {
    case 'none':
      if (existing) await db.update(ebayListings).set(base).where(eq(ebayListings.id, existing.id));
      return { queue: null, counted: null };
    case 'end':
      assertTransition(from, 'queued');
      await db.update(ebayListings).set({ ...base, status: 'queued', desiredState: 'ended', endReason: d.reason }).where(eq(ebayListings.id, existing!.id));
      return { queue: existing!.id, counted: 'ended' };
    case 'not_ready':
      if (d.keepLive && existing) {
        await db.update(ebayListings).set({ ...base, notReadyReasons: d.reasons }).where(eq(ebayListings.id, existing.id));
      } else if (existing) {
        assertTransition(from, 'not_ready');
        await db.update(ebayListings).set({ ...base, status: 'not_ready', desiredState: 'listed', notReadyReasons: d.reasons }).where(eq(ebayListings.id, existing.id));
      } else {
        await db
          .insert(ebayListings)
          .values({ companyId: getSingletonCompanyId(), channelId: ch.channel.id, kind: 'group', groupId, splitKey: d.splitKey, inventoryItemGroupKey: groupItemKey(groupId, d.splitKey), status: 'not_ready', notReadyReasons: d.reasons, lastEvaluatedAt: now })
          .onConflictDoNothing();
      }
      return { queue: null, counted: 'not_ready' };
    case 'publish': {
      const values = { ...base, status: 'queued', desiredState: 'listed', contentHash: d.plan.hash, deliveryCostId: d.plan.deliveryCostId, ebayCategoryId: d.plan.ebayCategoryId, inventoryItemGroupKey: d.plan.inventoryItemGroupKey, notReadyReasons: [], endReason: null };
      if (existing) {
        assertTransition(from, 'queued');
        await db.update(ebayListings).set(values).where(eq(ebayListings.id, existing.id));
        return { queue: existing.id, counted: 'queued' };
      }
      const [row] = await db
        .insert(ebayListings)
        .values({ companyId: getSingletonCompanyId(), channelId: ch.channel.id, kind: 'group', groupId, splitKey: d.plan.splitKey, ...values })
        .onConflictDoNothing()
        .returning({ id: ebayListings.id });
      return { queue: row?.id ?? null, counted: 'queued' };
    }
    case 'unchanged':
      assertTransition(from, d.status);
      await db.update(ebayListings).set({ ...base, status: d.status, outOfStockSince: d.outOfStockSince, notReadyReasons: [] }).where(eq(ebayListings.id, existing!.id));
      return { queue: null, counted: null };
  }
}

/** Evaluate some products of one channel now (List now, tests) with the shared engine. */
export async function evaluateProducts(ch: EbayChannel, productIds: string[], ctx: EngineContext, opts: DecideOptions = {}): Promise<{ queued: string[]; counts: Record<string, number> }> {
  const counts: Record<string, number> = { queued: 0, ended: 0, not_ready: 0 };
  const queued: string[] = [];
  const tally = (res: { queue: string | null; counted: 'queued' | 'ended' | 'not_ready' | null }) => {
    if (res.queue) queued.push(res.queue);
    if (res.counted) counts[res.counted] = (counts[res.counted] ?? 0) + 1;
  };
  const singles = async (ids: string[]) => {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const facts = await loadProductFacts(ch.channel.id, chunk, ctx.now);
      const existing = await existingSingles(ch.channel.id, chunk);
      for (const id of chunk) {
        const row = existing.get(id);
        tally(await applyDecision(ch, id, row, decideSingle(facts.get(id), toExisting(row), ctx, opts), ctx.now));
      }
    }
  };

  const groupOf = await groupIdsOf(productIds);
  await singles(productIds.filter((id) => !groupOf.has(id)));
  const groupIds = [...new Set(groupOf.values())];
  for (let i = 0; i < groupIds.length; i += 200) {
    for (const input of await loadGroupInputs(ch.channel.id, groupIds.slice(i, i + 200), ctx.now)) {
      const d = decideGroup(input, ctx, opts);
      const memberIds = input.members.map((m) => m.productId);
      if (d.mode === 'singles') {
        await singles(memberIds);
        continue;
      }
      for (const part of d.parts) tally(await applyGroupPart(ch, input.group.id, part, ctx.now));
      // Members still listed singly carry on as singles; other members' stale single rows retire.
      await singles([...input.liveSingles]);
      const stale = await existingSingles(ch.channel.id, memberIds.filter((id) => !input.liveSingles.has(id)));
      for (const [, row] of stale) {
        if (row.status !== 'ended' && row.status !== 'not_eligible' && !row.ebayListingId) {
          await getDb().update(ebayListings).set({ status: 'not_eligible', notReadyReasons: [], endReason: 'listed as part of its group', updatedAt: ctx.now }).where(eq(ebayListings.id, row.id));
        }
      }
    }
  }
  return { queued, counts };
}

export async function evaluateChannel(ch: EbayChannel, opts: { full?: boolean; now?: Date; productIds?: string[] } = {}): Promise<EvaluateReport> {
  const started = Date.now();
  const now = opts.now ?? new Date();
  const db = getDb();
  const ctx = await loadEngineContext(ch, now);
  const raw = ch.channel.config?.evaluateWatermark;
  const watermark = typeof raw === 'string' ? new Date(raw) : null;
  let full = !!opts.full || !watermark || localHour(now, ch.profile.timeZone) === FULL_PASS_HOUR;
  if (!full && watermark && (await configChangedSince(ch.channel.id, watermark))) full = true;

  let candidates: string[];
  if (opts.productIds) {
    candidates = opts.productIds;
    full = false;
  } else {
    const singleRows = await db
      .select({ id: ebayListings.productId, status: ebayListings.status })
      .from(ebayListings)
      .where(and(eq(ebayListings.channelId, ch.channel.id), eq(ebayListings.kind, 'single'), isNull(ebayListings.deletedAt)));
    // A group listing is watched through its members (any member stands for the group).
    const groupRows = await db
      .select({ id: products.id, status: ebayListings.status })
      .from(ebayListings)
      .innerJoin(products, eq(products.groupId, ebayListings.groupId))
      .where(and(eq(ebayListings.channelId, ch.channel.id), eq(ebayListings.kind, 'group'), isNull(ebayListings.deletedAt), isNull(products.deletedAt)));
    const listed = [...singleRows, ...groupRows].filter((r) => !!r.id);
    if (full) {
      // Scope first (cheap facts), then full facts only for what is in scope or listed.
      const hasInclude = ctx.scope.some((e) => e.action === 'include');
      const all = hasInclude ? (await db.select({ id: products.id }).from(products).where(isNull(products.deletedAt))).map((r) => r.id) : [];
      const scopeFacts = await loadScopeFacts(all);
      const inScope = scopeFacts.filter((f) => resolveScope(f, ctx.scope).inScope).map((f) => f.productId);
      candidates = [...new Set([...inScope, ...listed.map((r) => r.id!)])];
    } else {
      const changed = await changedProductIds(ch.channel.id, watermark!);
      const watch = listed.filter((r) => ['out_of_stock', 'queued'].includes(r.status)).map((r) => r.id!);
      candidates = [...new Set([...changed, ...watch])];
    }
  }

  const { queued, counts } = await evaluateProducts(ch, candidates, ctx);
  // Also re-queue anything left queued for over an hour (a refused or lost job).
  const stuck = await db
    .select({ id: ebayListings.id })
    .from(ebayListings)
    .where(and(eq(ebayListings.channelId, ch.channel.id), eq(ebayListings.status, 'queued'), isNull(ebayListings.deletedAt), sql`${ebayListings.updatedAt} < ${new Date(now.getTime() - 3600_000)}`));
  const toQueue = [...new Set([...queued, ...stuck.map((s) => s.id)])];
  if (toQueue.length && outboundAllowed('listing', ch)) await queuePublish(toQueue);
  if (!opts.productIds) await patchChannelConfig(ch.channel.id, { evaluateWatermark: now.toISOString() });
  return { channelId: ch.channel.id, full, looked: candidates.length, queued: counts.queued ?? 0, ended: counts.ended ?? 0, notReady: counts.not_ready ?? 0, ms: Date.now() - started };
}

export async function runEvaluate(opts: { channelId?: string; full?: boolean; now?: Date } = {}): Promise<EvaluateReport[]> {
  const chs = opts.channelId ? [await loadEbayChannel(opts.channelId)] : await listEbayChannels();
  const out: EvaluateReport[] = [];
  for (const ch of chs) out.push(await evaluateChannel(ch, opts));
  return out;
}
