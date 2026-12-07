/**
 * Everything the listing engine needs about a batch of products, loaded in a
 * few chunked queries (1,000 products per round) so a catalogue of 100,000
 * SKUs stays cheap to evaluate.
 *
 * The channel price mirrors ChannelService.getChannelPrice exactly (no row:
 * the base price; a row not offered: none; else its override or the base).
 * Store membership mirrors the storefronts' rule (a row for the store decides;
 * no rows at all: offered everywhere; rows only for other channels: not here).
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import {
  categories,
  channels,
  productChannels,
  productGroupChannels,
  productImages,
  productListingSettings,
  products,
  supplierProducts,
  suppliers,
} from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { getVariantAvailabilityBatch } from '../storefront/availability.js';

export const CHUNK = 1000;

export type ListingMode = 'auto' | 'always' | 'never';

export interface ProductFacts {
  productId: string;
  name: string;
  stockCode: string | null;
  groupId: string | null;
  brand: string | null;
  ean: string | null;
  mpn: string | null;
  weight: string | null;
  attributes: Record<string, string> | null;
  categoryId: string | null;
  categoryIds: string[];
  images: Array<string | null>;
  description: string | null;
  basePrice: string | null;
  updatedAt: Date;
  supplierIds: string[];
  storeChannelIds: string[];
  warehouseFreeStock: number;
  supplierFreeStock: number;
  /** Hours since the freshest supplier figure that shows stock; null when none does. */
  supplierSnapshotAgeHours: number | null;
  /** The supplier a drop-ship order would go to (priority, then id), with its cost. */
  bestSupplier: { supplierId: string; cost: number | null } | null;
  /** Drop-ship suppliers mapped to the product, by priority, whether or not they have stock. */
  dropshipSupplierIds: string[];
  /** VAT-inclusive price on this channel; null when not offered. */
  price: number | null;
  /** Cost ex VAT when known (landed cost, else the supplier's, else the expected next cost). */
  cost: number | null;
  mode: ListingMode;
  quantityCap: number | null;
  stockBuffer: number | null;
  skuDuplicate: boolean;
  deleted: boolean;
}

export async function chunked<T, R>(items: T[], fn: (chunk: T[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(...(await fn(items.slice(i, i + CHUNK))));
  return out;
}

const num = (v: string | number | null | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export async function loadProductFacts(channelId: string, productIds: string[], now: Date = new Date()): Promise<Map<string, ProductFacts>> {
  const db = getDb();
  const companyId = getSingletonCompanyId();
  const out = new Map<string, ProductFacts>();
  if (productIds.length === 0) return out;

  const storefronts = await db.select({ id: channels.id }).from(channels).where(and(eq(channels.kind, 'STOREFRONT'), eq(channels.isActive, true), isNull(channels.deletedAt)));
  const storefrontIds = storefronts.map((s) => s.id);
  const parents = new Map((await db.select({ id: categories.id, parentId: categories.parentId }).from(categories)).map((c) => [c.id, c.parentId]));

  for (let i = 0; i < productIds.length; i += CHUNK) {
    const ids = productIds.slice(i, i + CHUNK);
    const rows = await db.select().from(products).where(inArray(products.id, ids));
    const pcs = await db
      .select({ productId: productChannels.productId, channelId: productChannels.channelId, isOffered: productChannels.isOffered, price: productChannels.priceOverrideGbp })
      .from(productChannels)
      .where(and(inArray(productChannels.productId, ids), isNull(productChannels.deletedAt)));
    const sps = await db
      .select({
        productId: supplierProducts.productId,
        supplierId: supplierProducts.supplierId,
        cost: supplierProducts.costGbp,
        stock: supplierProducts.lastKnownStock,
        polledAt: supplierProducts.lastPolledAt,
        priority: supplierProducts.priority,
        buffer: suppliers.stockBuffer,
        dropship: suppliers.isDropshipActive,
      })
      .from(supplierProducts)
      .innerJoin(suppliers, eq(suppliers.id, supplierProducts.supplierId))
      .where(and(inArray(supplierProducts.productId, ids), eq(supplierProducts.isActive, true), isNull(supplierProducts.deletedAt)));
    const imgs = await db
      .select({ productId: productImages.productId, url: productImages.imageUrl, priority: productImages.priority })
      .from(productImages)
      .where(and(inArray(productImages.productId, ids), isNull(productImages.deletedAt)));
    const settingsRows = await db
      .select()
      .from(productListingSettings)
      .where(and(inArray(productListingSettings.productId, ids), eq(productListingSettings.channelId, channelId), isNull(productListingSettings.deletedAt)));
    const groupIds = [...new Set(rows.map((r) => r.groupId).filter((g): g is string => !!g))];
    const groupModes = groupIds.length
      ? await db
          .select({ groupId: productGroupChannels.groupId, mode: productGroupChannels.listingMode })
          .from(productGroupChannels)
          .where(and(inArray(productGroupChannels.groupId, groupIds), eq(productGroupChannels.channelId, channelId), isNull(productGroupChannels.deletedAt)))
      : [];
    const codes = [...new Set(rows.map((r) => r.stockCode?.trim()).filter((c): c is string => !!c))];
    const dupRows = codes.length
      ? await db
          .select({ code: products.stockCode, n: sql<number>`count(*)::int` })
          .from(products)
          .where(and(inArray(products.stockCode, codes), isNull(products.deletedAt)))
          .groupBy(products.stockCode)
      : [];
    const duplicates = new Set(dupRows.filter((d) => Number(d.n) > 1).map((d) => d.code));
    const avail = await getVariantAvailabilityBatch(companyId, ids);

    for (const p of rows) {
      const myPcs = pcs.filter((x) => x.productId === p.id);
      const ebayRow = myPcs.find((x) => x.channelId === channelId);
      const base = p.minSellingPrice ?? '0';
      const price = !ebayRow ? num(base) : !ebayRow.isOffered ? null : num(ebayRow.price ?? base);
      const storeChannelIds = myPcs.length === 0 ? storefrontIds : storefrontIds.filter((s) => myPcs.some((x) => x.channelId === s && x.isOffered));
      const mySps = sps.filter((x) => x.productId === p.id && x.dropship);
      const withStock = mySps.filter((x) => (x.stock ?? 0) - (x.buffer ?? 0) > 0);
      const freshest = withStock.reduce<Date | null>((acc, x) => (x.polledAt && (!acc || x.polledAt > acc) ? x.polledAt : acc), null);
      const best = [...withStock].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.supplierId.localeCompare(b.supplierId))[0];
      const settings = settingsRows.find((x) => x.productId === p.id);
      const groupMode = groupModes.find((g) => g.groupId === p.groupId)?.mode as ListingMode | undefined;
      const a = avail.get(p.id);
      const cat = p.categoryId;
      const landed = p.landedCostPence && p.landedCostPence > 0 ? p.landedCostPence / 100 : null;
      const gallery = Array.isArray(p.galleryImageUrls) ? (p.galleryImageUrls as string[]) : [];
      out.set(p.id, {
        productId: p.id,
        name: p.name,
        stockCode: p.stockCode,
        groupId: p.groupId,
        brand: p.brand,
        ean: p.ean,
        mpn: p.manufacturerPartNumber,
        weight: p.weight,
        attributes: (p.attributes as Record<string, string> | null) ?? null,
        categoryId: cat,
        categoryIds: cat ? [cat, ...(parents.get(cat) ? [parents.get(cat)!] : [])] : [],
        images: [p.heroImageUrl, ...gallery, ...imgs.filter((x) => x.productId === p.id).sort((x, y) => (x.priority ?? 0) - (y.priority ?? 0)).map((x) => x.url)],
        description: p.longDescription || p.description || p.shortDescription || null,
        basePrice: p.minSellingPrice,
        updatedAt: p.updatedAt,
        supplierIds: [...new Set([...mySps.map((x) => x.supplierId), ...(p.supplierId ? [p.supplierId] : [])])],
        storeChannelIds,
        warehouseFreeStock: a?.warehouseFreeStock ?? 0,
        supplierFreeStock: a?.supplierFreeStock ?? 0,
        supplierSnapshotAgeHours: freshest ? (now.getTime() - freshest.getTime()) / 3_600_000 : null,
        bestSupplier: best ? { supplierId: best.supplierId, cost: num(best.cost) } : null,
        dropshipSupplierIds: [...mySps].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.supplierId.localeCompare(b.supplierId)).map((x) => x.supplierId),
        price,
        cost: landed ?? (best ? num(best.cost) : null) ?? (num(p.expectedNextCost) && num(p.expectedNextCost)! > 0 ? num(p.expectedNextCost) : null),
        mode: (settings?.listingMode as ListingMode | null) ?? groupMode ?? 'auto',
        quantityCap: settings?.quantityCap ?? null,
        stockBuffer: settings?.stockBuffer ?? null,
        skuDuplicate: !!p.stockCode && duplicates.has(p.stockCode.trim()),
        deleted: !!p.deletedAt,
      });
    }
  }
  return out;
}
