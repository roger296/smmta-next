/**
 * Categories, item specifics and sizes per eBay site (decision B17;
 * docs/ebay/SPEC.md § Listing engine, Variation listings).
 *
 *  - Mapping is manual: eBay's suggestions for our category's name are shown,
 *    a person picks one. Nothing is mapped automatically.
 *  - A mapped category's required and recommended item specifics are fetched
 *    from the Taxonomy API and cached for ASPECT_TTL_MS.
 *  - Default values per category fill specifics every product shares.
 *  - Sizes: our size values map to the site's allowed values for the category.
 *    A size is mapped when the size map names it (case ignored) or eBay's list
 *    contains it exactly, case ignored. Anything else is reported as unmapped,
 *    never guessed.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { categories, ebayCategoryMap, products } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { getEbay, type EbayCategorySuggestion, type EbayItemAspect } from '../../integrations/ebay/index.js';
import { compareSizes } from '../storefront/sizes.js';
import { callContext, loadEbayChannel, patchChannelConfig, type EbayChannel } from './ebay-channels.js';
import { getEbayTokens } from './token.service.js';

export const ASPECT_TTL_MS = 7 * 86_400_000;

export type CategoryMapRow = typeof ebayCategoryMap.$inferSelect;

export class CategoryMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CategoryMappingError';
  }
}

async function treeId(ch: EbayChannel): Promise<string> {
  const cached = ch.channel.config?.categoryTreeId;
  if (typeof cached === 'string' && cached) return cached;
  const id = await getEbay(getEbayTokens()).listing.getDefaultCategoryTreeId(callContext(ch));
  await patchChannelConfig(ch.channel.id, { categoryTreeId: id });
  return id;
}

export interface CategoryRowView {
  categoryId: string;
  name: string;
  parentId: string | null;
  productCount: number;
  mapping: null | {
    ebayCategoryId: string;
    ebayCategoryName: string | null;
    condition: string;
    defaultAspects: Record<string, string[]>;
    sizeMap: Record<string, string>;
    sizeAspectName: string | null;
    aspectsFetchedAt: string | null;
    requiredAspects: string[];
  };
}

export class CategoriesService {
  async list(channelId: string): Promise<CategoryRowView[]> {
    const db = getDb();
    const cats = await db
      .select({ id: categories.id, name: categories.name, parentId: categories.parentId, n: sql<number>`(select count(*)::int from ${products} p where p.category_id = ${categories.id} and p.deleted_at is null)` })
      .from(categories)
      .where(isNull(categories.deletedAt))
      .orderBy(categories.sortOrder, categories.name);
    const maps = await db.select().from(ebayCategoryMap).where(and(eq(ebayCategoryMap.channelId, channelId), isNull(ebayCategoryMap.deletedAt)));
    return cats.map((c) => {
      const m = maps.find((x) => x.categoryId === c.id);
      return {
        categoryId: c.id,
        name: c.name,
        parentId: c.parentId,
        productCount: Number(c.n),
        mapping: m
          ? {
              ebayCategoryId: m.ebayCategoryId,
              ebayCategoryName: m.ebayCategoryName,
              condition: m.condition,
              defaultAspects: m.defaultAspects,
              sizeMap: m.sizeMap,
              sizeAspectName: m.sizeAspectName,
              aspectsFetchedAt: m.aspectsFetchedAt?.toISOString() ?? null,
              requiredAspects: ((m.aspects as EbayItemAspect[] | null) ?? []).filter((a) => a.required).map((a) => a.name),
            }
          : null,
      };
    });
  }

  async suggestions(channelId: string, categoryId: string, query?: string): Promise<EbayCategorySuggestion[]> {
    const ch = await loadEbayChannel(channelId);
    const [cat] = await getDb().select().from(categories).where(eq(categories.id, categoryId));
    if (!cat) throw new CategoryMappingError('Unknown category');
    return getEbay(getEbayTokens()).listing.getCategorySuggestions(callContext(ch), await treeId(ch), query?.trim() || cat.name);
  }

  async setMapping(
    channelId: string,
    categoryId: string,
    input: { ebayCategoryId: string; ebayCategoryName?: string; condition?: string; defaultAspects?: Record<string, string[]>; sizeAspectName?: string | null },
  ): Promise<CategoryMapRow> {
    if (!/^\d{1,20}$/.test(input.ebayCategoryId)) throw new CategoryMappingError('An eBay category id is a number');
    const db = getDb();
    const [cat] = await db.select({ id: categories.id }).from(categories).where(eq(categories.id, categoryId));
    if (!cat) throw new CategoryMappingError('Unknown category');
    const [existing] = await db.select().from(ebayCategoryMap).where(and(eq(ebayCategoryMap.channelId, channelId), eq(ebayCategoryMap.categoryId, categoryId)));
    const changedCategory = existing && existing.ebayCategoryId !== input.ebayCategoryId;
    const values = {
      ebayCategoryId: input.ebayCategoryId,
      ebayCategoryName: input.ebayCategoryName ?? (changedCategory ? null : existing?.ebayCategoryName ?? null),
      condition: input.condition ?? existing?.condition ?? 'NEW',
      defaultAspects: input.defaultAspects ?? existing?.defaultAspects ?? {},
      sizeAspectName: input.sizeAspectName !== undefined ? input.sizeAspectName : changedCategory ? null : (existing?.sizeAspectName ?? null),
      // A different eBay category has different specifics and sizes: forget the old ones.
      aspects: changedCategory ? null : existing?.aspects,
      aspectsFetchedAt: changedCategory ? null : existing?.aspectsFetchedAt,
      sizeMap: changedCategory ? {} : (existing?.sizeMap ?? {}),
      deletedAt: null,
      updatedAt: new Date(),
    };
    if (existing) {
      const [row] = await db.update(ebayCategoryMap).set(values).where(eq(ebayCategoryMap.id, existing.id)).returning();
      return row!;
    }
    const [row] = await db.insert(ebayCategoryMap).values({ companyId: getSingletonCompanyId(), channelId, categoryId, ...values }).returning();
    return row!;
  }

  async removeMapping(channelId: string, categoryId: string): Promise<boolean> {
    const rows = await getDb()
      .update(ebayCategoryMap)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(ebayCategoryMap.channelId, channelId), eq(ebayCategoryMap.categoryId, categoryId), isNull(ebayCategoryMap.deletedAt)))
      .returning({ id: ebayCategoryMap.id });
    return rows.length > 0;
  }

  async mapping(channelId: string, categoryId: string): Promise<CategoryMapRow | undefined> {
    const [row] = await getDb()
      .select()
      .from(ebayCategoryMap)
      .where(and(eq(ebayCategoryMap.channelId, channelId), eq(ebayCategoryMap.categoryId, categoryId), isNull(ebayCategoryMap.deletedAt)));
    return row;
  }

  /** The eBay category's specifics, from the cache when younger than the TTL. */
  async aspects(channelId: string, categoryId: string, opts: { refresh?: boolean } = {}): Promise<EbayItemAspect[]> {
    const row = await this.mapping(channelId, categoryId);
    if (!row) throw new CategoryMappingError('That category is not mapped to eBay');
    const fresh = row.aspects && row.aspectsFetchedAt && Date.now() - row.aspectsFetchedAt.getTime() < ASPECT_TTL_MS;
    if (fresh && !opts.refresh) return row.aspects as EbayItemAspect[];
    const ch = await loadEbayChannel(channelId);
    const list = await getEbay(getEbayTokens()).listing.getItemAspectsForCategory(callContext(ch), await treeId(ch), row.ebayCategoryId);
    const sizeAspect = row.sizeAspectName ?? list.find((a) => a.enabledForVariations && /\bsize\b/i.test(a.name))?.name ?? null;
    await getDb().update(ebayCategoryMap).set({ aspects: list, aspectsFetchedAt: new Date(), sizeAspectName: sizeAspect, updatedAt: new Date() }).where(eq(ebayCategoryMap.id, row.id));
    return list;
  }

  async setSizeMap(channelId: string, categoryId: string, sizeMap: Record<string, string>): Promise<CategoryMapRow> {
    const row = await this.mapping(channelId, categoryId);
    if (!row) throw new CategoryMappingError('That category is not mapped to eBay');
    const clean = Object.fromEntries(Object.entries(sizeMap).filter(([k, v]) => k.trim() && v.trim()).map(([k, v]) => [k.trim(), v.trim()]));
    const [out] = await getDb().update(ebayCategoryMap).set({ sizeMap: clean, updatedAt: new Date() }).where(eq(ebayCategoryMap.id, row.id)).returning();
    return out!;
  }

  /** Our size values used by the category's products, in size order, each with its eBay value or null. */
  async sizeReport(channelId: string, categoryId: string): Promise<Array<{ size: string; ebayValue: string | null }>> {
    const row = await this.mapping(channelId, categoryId);
    if (!row) throw new CategoryMappingError('That category is not mapped to eBay');
    const used = await getDb()
      .selectDistinct({ size: sql<string>`${products.attributes}->>'size'` })
      .from(products)
      .where(and(eq(products.categoryId, categoryId), isNull(products.deletedAt), sql`${products.attributes}->>'size' is not null`));
    return used
      .map((u) => u.size)
      .filter(Boolean)
      .sort(compareSizes)
      .map((size) => ({ size, ebayValue: mapSize(row, size) }));
  }
}

/** The site's value for one of our sizes, or null when it is not mapped. Case is ignored. */
export function mapSize(row: Pick<CategoryMapRow, 'sizeMap' | 'aspects' | 'sizeAspectName'>, size: string): string | null {
  const want = size.trim().toLowerCase();
  if (!want) return null;
  for (const [ours, theirs] of Object.entries(row.sizeMap ?? {})) {
    if (ours.trim().toLowerCase() === want) return theirs;
  }
  const aspects = (row.aspects as EbayItemAspect[] | null) ?? [];
  const sizeAspect = aspects.find((a) => a.name === row.sizeAspectName) ?? aspects.find((a) => a.enabledForVariations && /\bsize\b/i.test(a.name));
  const exact = sizeAspect?.values.find((v) => v.trim().toLowerCase() === want);
  return exact ?? null;
}
