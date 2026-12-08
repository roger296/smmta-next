/**
 * Loads what the listing engine needs about a channel: its scope entries,
 * rules, delivery costs, category maps and location keys.
 */
import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { getEnv } from '../../config/env.js';
import { channelListingRules, channelListingScopes, ebayCategoryMap, suppliers } from '../../db/schema/index.js';
import type { CategoryMapRow } from './categories.service.js';
import { loadDeliveryRows } from './delivery-costs.service.js';
import type { EbayChannel } from './ebay-channels.js';
import type { EngineContext } from './listing-engine.js';
import type { ListingRule } from './rules.js';
import type { ScopeEntry, ScopeLevel } from './scope.js';
import { locationKeysOf } from './setup.service.js';

export async function loadScopeEntries(channelId: string): Promise<ScopeEntry[]> {
  const rows = await getDb()
    .select()
    .from(channelListingScopes)
    .where(and(eq(channelListingScopes.channelId, channelId), eq(channelListingScopes.isActive, true), isNull(channelListingScopes.deletedAt)));
  return rows.map((r) => ({ level: r.level as ScopeLevel, refId: r.refId, action: r.action as 'include' | 'exclude', isActive: r.isActive }));
}

export async function loadRules(channelId: string): Promise<ListingRule[]> {
  const rows = await getDb()
    .select()
    .from(channelListingRules)
    .where(and(eq(channelListingRules.channelId, channelId), isNull(channelListingRules.deletedAt)));
  const n = (v: string | null) => (v === null ? null : Number(v));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    source: r.source as 'warehouse' | 'supplier',
    minFreeStock: r.minFreeStock,
    maxPrice: n(r.maxPrice),
    minPrice: n(r.minPrice),
    maxSnapshotAgeHours: n(r.maxSnapshotAgeHours),
    storeChannelId: r.storeChannelId,
    supplierId: r.supplierId,
    categoryId: r.categoryId,
    brand: r.brand,
    isActive: r.isActive,
  }));
}

/** Where relative image paths (uploads served by the API) are reached publicly. */
export function publicImageBase(): string {
  return getEnv().ADMIN_BASE_URL;
}

export async function loadEngineContext(ch: EbayChannel, now: Date = new Date()): Promise<EngineContext> {
  const db = getDb();
  const maps = await db.select().from(ebayCategoryMap).where(and(eq(ebayCategoryMap.channelId, ch.channel.id), isNull(ebayCategoryMap.deletedAt)));
  const sups = await db.select({ id: suppliers.id, sla: suppliers.dispatchSlaMaxDays }).from(suppliers);
  return {
    channel: ch,
    scope: await loadScopeEntries(ch.channel.id),
    // A drop-ship rule with no snapshot age of its own uses the channel's (B8).
    rules: (await loadRules(ch.channel.id)).map((r) => (r.source === 'supplier' && r.maxSnapshotAgeHours === null ? { ...r, maxSnapshotAgeHours: ch.settings.maxSnapshotAgeHours } : r)),
    deliveryRows: await loadDeliveryRows(ch.channel.id, ch.profile.homeCountry),
    categoryMaps: new Map<string, CategoryMapRow>(maps.map((m) => [m.categoryId, m])),
    locationKeys: locationKeysOf(ch),
    publicImageBase: publicImageBase(),
    supplierHandlingDays: new Map(sups.map((x) => [x.id, x.sla ?? 5])),
    now,
  };
}
