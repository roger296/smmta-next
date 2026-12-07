/**
 * Scope entries and listing rules: storage, the batched scope resolution, and
 * the preview of how many products a change would add or remove.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { categories, channelListingRules, channelListingScopes, channels, productChannels, products, supplierProducts } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { CHUNK } from './listing-facts.js';
import { loadScopeEntries } from './listing-context.js';
import { DEFAULT_RULES } from './rules.js';
import { resolveScope, SCOPE_LEVELS, type ScopeEntry, type ScopeFacts, type ScopeLevel } from './scope.js';

export class ScopeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeValidationError';
  }
}

/** Scope facts for many products: a handful of chunked queries. */
export async function loadScopeFacts(productIds: string[]): Promise<ScopeFacts[]> {
  const db = getDb();
  const storefronts = (await db.select({ id: channels.id }).from(channels).where(and(eq(channels.kind, 'STOREFRONT'), eq(channels.isActive, true), isNull(channels.deletedAt)))).map((s) => s.id);
  const parents = new Map((await db.select({ id: categories.id, parentId: categories.parentId }).from(categories)).map((c) => [c.id, c.parentId]));
  const out: ScopeFacts[] = [];
  for (let i = 0; i < productIds.length; i += CHUNK) {
    const ids = productIds.slice(i, i + CHUNK);
    const rows = await db
      .select({ id: products.id, groupId: products.groupId, brand: products.brand, categoryId: products.categoryId, supplierId: products.supplierId })
      .from(products)
      .where(and(inArray(products.id, ids), isNull(products.deletedAt)));
    const pcs = await db
      .select({ productId: productChannels.productId, channelId: productChannels.channelId, isOffered: productChannels.isOffered })
      .from(productChannels)
      .where(and(inArray(productChannels.productId, ids), isNull(productChannels.deletedAt)));
    const sps = await db
      .select({ productId: supplierProducts.productId, supplierId: supplierProducts.supplierId })
      .from(supplierProducts)
      .where(and(inArray(supplierProducts.productId, ids), eq(supplierProducts.isActive, true), isNull(supplierProducts.deletedAt)));
    const pcBy = new Map<string, typeof pcs>();
    for (const r of pcs) pcBy.set(r.productId, [...(pcBy.get(r.productId) ?? []), r]);
    const spBy = new Map<string, string[]>();
    for (const r of sps) spBy.set(r.productId, [...(spBy.get(r.productId) ?? []), r.supplierId]);
    for (const p of rows) {
      const mine = pcBy.get(p.id) ?? [];
      out.push({
        productId: p.id,
        groupId: p.groupId,
        brand: p.brand,
        categoryIds: p.categoryId ? [p.categoryId, ...(parents.get(p.categoryId) ? [parents.get(p.categoryId)!] : [])] : [],
        supplierIds: [...new Set([...(spBy.get(p.id) ?? []), ...(p.supplierId ? [p.supplierId] : [])])],
        storeChannelIds: mine.length === 0 ? storefronts : storefronts.filter((s) => mine.some((m) => m.channelId === s && m.isOffered)),
      });
    }
  }
  return out;
}

/** Every product id a set of entries could touch; with no include entries, none. */
export async function candidateProductIds(entries: ScopeEntry[]): Promise<string[]> {
  if (!entries.some((e) => e.action === 'include' && e.isActive !== false)) return [];
  const rows = await getDb().select({ id: products.id }).from(products).where(isNull(products.deletedAt));
  return rows.map((r) => r.id);
}

/** The products in scope under a set of entries. */
export async function productsInScope(entries: ScopeEntry[]): Promise<Set<string>> {
  const ids = await candidateProductIds(entries);
  const facts = await loadScopeFacts(ids);
  return new Set(facts.filter((f) => resolveScope(f, entries).inScope).map((f) => f.productId));
}

export interface ScopeEntryInput {
  level: ScopeLevel;
  refId: string;
  action: 'include' | 'exclude';
  note?: string | null;
}

export function validateEntry(e: ScopeEntryInput): ScopeEntryInput {
  if (!SCOPE_LEVELS.includes(e.level)) throw new ScopeValidationError(`Unknown level "${e.level}"`);
  if (e.action !== 'include' && e.action !== 'exclude') throw new ScopeValidationError('Action must be include or exclude');
  const refId = e.level === 'everything' ? '' : e.refId.trim();
  if (e.level !== 'everything' && !refId) throw new ScopeValidationError(`A ${e.level} entry needs to name the ${e.level}`);
  if (e.level !== 'everything' && e.level !== 'brand' && !/^[0-9a-f-]{36}$/i.test(refId)) throw new ScopeValidationError(`A ${e.level} entry needs its id`);
  return { ...e, refId };
}

export class ScopeService {
  async list(channelId: string) {
    return getDb().select().from(channelListingScopes).where(and(eq(channelListingScopes.channelId, channelId), isNull(channelListingScopes.deletedAt)));
  }

  /** How many products are in scope now, and after the proposed change. Nothing is saved. */
  async preview(channelId: string, change: { add?: ScopeEntryInput[]; removeIds?: string[] }): Promise<{ before: number; after: number; added: number; removed: number }> {
    const current = await this.list(channelId);
    const now = current.filter((r) => r.isActive).map((r) => ({ level: r.level as ScopeLevel, refId: r.refId, action: r.action as 'include' | 'exclude' }));
    const next = [
      ...current.filter((r) => r.isActive && !(change.removeIds ?? []).includes(r.id)).map((r) => ({ level: r.level as ScopeLevel, refId: r.refId, action: r.action as 'include' | 'exclude' })),
      ...(change.add ?? []).map(validateEntry),
    ];
    const ids = await candidateProductIds([...now, ...next]);
    const facts = await loadScopeFacts(ids);
    let before = 0;
    let after = 0;
    let added = 0;
    let removed = 0;
    for (const f of facts) {
      const a = resolveScope(f, now).inScope;
      const b = resolveScope(f, next).inScope;
      if (a) before++;
      if (b) after++;
      if (!a && b) added++;
      if (a && !b) removed++;
    }
    return { before, after, added, removed };
  }

  async add(channelId: string, e: ScopeEntryInput) {
    const v = validateEntry(e);
    const [row] = await getDb()
      .insert(channelListingScopes)
      .values({ companyId: getSingletonCompanyId(), channelId, level: v.level, refId: v.refId, action: v.action, note: v.note ?? null })
      .returning();
    return row!;
  }

  async setActive(channelId: string, id: string, isActive: boolean) {
    const [row] = await getDb()
      .update(channelListingScopes)
      .set({ isActive, updatedAt: new Date() })
      .where(and(eq(channelListingScopes.id, id), eq(channelListingScopes.channelId, channelId)))
      .returning();
    return row;
  }

  async remove(channelId: string, id: string) {
    const rows = await getDb()
      .update(channelListingScopes)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(channelListingScopes.id, id), eq(channelListingScopes.channelId, channelId), isNull(channelListingScopes.deletedAt)))
      .returning({ id: channelListingScopes.id });
    return rows.length > 0;
  }

  /** How many products each entry covers on its own (for the Scope screen). */
  async coverage(channelId: string): Promise<Record<string, number>> {
    const entries = await this.list(channelId);
    const ids = entries.length ? (await getDb().select({ id: products.id }).from(products).where(isNull(products.deletedAt))).map((r) => r.id) : [];
    const facts = await loadScopeFacts(ids);
    const out: Record<string, number> = {};
    for (const e of entries) {
      const one = [{ level: e.level as ScopeLevel, refId: e.refId, action: 'include' as const }];
      out[e.id] = facts.filter((f) => resolveScope(f, one).inScope).length;
    }
    return out;
  }
}

/** Seeds the two default rules for a channel; idempotent (keyed by seed key). */
export async function ensureDefaultRules(channelId: string): Promise<number> {
  const db = getDb();
  let created = 0;
  for (const r of DEFAULT_RULES) {
    const rows = await db
      .insert(channelListingRules)
      .values({
        companyId: getSingletonCompanyId(),
        channelId,
        seedKey: r.seedKey,
        name: r.name,
        source: r.source,
        minFreeStock: r.minFreeStock,
        maxPrice: r.maxPrice === null ? null : r.maxPrice.toFixed(2),
        minPrice: r.minPrice === null ? null : r.minPrice.toFixed(2),
        maxSnapshotAgeHours: r.maxSnapshotAgeHours === null ? null : String(r.maxSnapshotAgeHours),
      })
      .onConflictDoNothing()
      .returning({ id: channelListingRules.id });
    created += rows.length;
  }
  return created;
}

export interface RuleInput {
  name: string;
  source: 'warehouse' | 'supplier';
  minFreeStock: number;
  maxPrice?: number | null;
  minPrice?: number | null;
  maxSnapshotAgeHours?: number | null;
  storeChannelId?: string | null;
  supplierId?: string | null;
  categoryId?: string | null;
  brand?: string | null;
  isActive?: boolean;
}

const dec = (v: number | null | undefined, dp: number) => (v === null || v === undefined ? null : v.toFixed(dp));

export class RulesService {
  async list(channelId: string) {
    return getDb().select().from(channelListingRules).where(and(eq(channelListingRules.channelId, channelId), isNull(channelListingRules.deletedAt)));
  }

  async save(channelId: string, input: RuleInput, id?: string) {
    if (!input.name.trim()) throw new ScopeValidationError('A rule needs a name');
    if (input.minFreeStock < 0) throw new ScopeValidationError('Free stock cannot be negative');
    if (input.maxPrice !== undefined && input.maxPrice !== null && input.minPrice !== undefined && input.minPrice !== null && input.minPrice > input.maxPrice) {
      throw new ScopeValidationError('The minimum price is above the maximum');
    }
    const values = {
      name: input.name.trim(),
      source: input.source,
      minFreeStock: input.minFreeStock,
      maxPrice: dec(input.maxPrice, 2),
      minPrice: dec(input.minPrice, 2),
      maxSnapshotAgeHours: dec(input.maxSnapshotAgeHours, 2),
      storeChannelId: input.storeChannelId ?? null,
      supplierId: input.supplierId ?? null,
      categoryId: input.categoryId ?? null,
      brand: input.brand?.trim() || null,
      isActive: input.isActive ?? true,
      updatedAt: new Date(),
    };
    const db = getDb();
    if (id) {
      const [row] = await db.update(channelListingRules).set(values).where(and(eq(channelListingRules.id, id), eq(channelListingRules.channelId, channelId))).returning();
      if (!row) throw new ScopeValidationError('That rule no longer exists');
      return row;
    }
    const [row] = await db.insert(channelListingRules).values({ companyId: getSingletonCompanyId(), channelId, ...values }).returning();
    return row!;
  }

  async remove(channelId: string, id: string) {
    const rows = await getDb()
      .update(channelListingRules)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(channelListingRules.id, id), eq(channelListingRules.channelId, channelId), isNull(channelListingRules.deletedAt)))
      .returning({ id: channelListingRules.id });
    return rows.length > 0;
  }
}

export { loadScopeEntries };
