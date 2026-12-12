import { eq, and, ilike, isNull, sql, count, asc } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import {
  products,
  productGroups,
  productImages,
  productCategoryMappings,
  stockItems,
} from '../../db/schema/index.js';
import type {
  CreateProductInput,
  UpdateProductInput,
  ProductQueryInput,
  CreateProductGroupInput,
  UpdateProductGroupInput,
} from './product.schema.js';
import { paginationOffset, paginationMeta } from '../../shared/utils/pagination.js';
import type { DbTx } from '../../shared/events/emit.js';
import { reviveRetired } from './end-of-life.js';

/**
 * ProductService — CRUD and search for the product catalogue.
 *
 * Mirrors key methods from the old ProductServices.cs:
 *   GetAll, GetById, Insert, Update, Delete, checkStockCode, checkEan
 *
 * Source: Libraries/DSB.Service/Products/ProductServices.cs
 */
export class ProductService {
  private db = getDb();

  // ----------------------------------------------------------------
  // List / Search
  // ----------------------------------------------------------------

  async list(companyId: string, query: ProductQueryInput) {
    const { page, pageSize, search, categoryId, manufacturerId, productType } = query;
    const offset = paginationOffset(page, pageSize);

    const conditions = [
      eq(products.companyId, companyId),
      isNull(products.deletedAt),
    ];

    if (search) {
      conditions.push(
        sql`(${ilike(products.name, `%${search}%`)} OR ${ilike(products.stockCode, `%${search}%`)} OR ${ilike(products.ean, `%${search}%`)})`,
      );
    }
    if (manufacturerId) conditions.push(eq(products.manufacturerId, manufacturerId));
    if (productType) conditions.push(eq(products.productType, productType));

    const where = and(...conditions);

    const [totalResult, rows] = await Promise.all([
      this.db.select({ count: count() }).from(products).where(where),
      this.db.query.products.findMany({
        where,
        with: { manufacturer: true, images: true },
        limit: pageSize,
        offset,
        orderBy: (p, { desc }) => [desc(p.createdAt)],
      }),
    ]);

    // If filtering by category, do a subquery join
    let filteredRows = rows;
    if (categoryId) {
      const mappedProductIds = await this.db
        .select({ productId: productCategoryMappings.productId })
        .from(productCategoryMappings)
        .where(
          and(
            eq(productCategoryMappings.categoryId, categoryId),
            isNull(productCategoryMappings.deletedAt),
          ),
        );
      const idSet = new Set(mappedProductIds.map((r) => r.productId));
      filteredRows = rows.filter((r) => idSet.has(r.id));
    }

    const total = totalResult[0]?.count ?? 0;
    return {
      data: filteredRows,
      ...paginationMeta(Number(total), page, pageSize),
    };
  }

  // ----------------------------------------------------------------
  // Get by ID (with relations)
  // ----------------------------------------------------------------

  async getById(id: string, companyId: string) {
    const product = await this.db.query.products.findFirst({
      where: and(
        eq(products.id, id),
        eq(products.companyId, companyId),
        isNull(products.deletedAt),
      ),
      with: {
        manufacturer: true,
        images: true,
        categoryMappings: true,
        stockItems: {
          where: and(
            eq(stockItems.status, 'IN_STOCK'),
            isNull(stockItems.deletedAt),
          ),
        },
      },
    });

    if (!product) return null;

    // Aggregate stock levels per warehouse
    const stockByWarehouse = await this.db
      .select({
        warehouseId: stockItems.warehouseId,
        totalQty: sql<number>`sum(${stockItems.quantity})`,
        totalValue: sql<number>`sum(cast(${stockItems.value} as numeric) * ${stockItems.quantity})`,
      })
      .from(stockItems)
      .where(
        and(
          eq(stockItems.productId, id),
          eq(stockItems.companyId, companyId),
          eq(stockItems.status, 'IN_STOCK'),
          isNull(stockItems.deletedAt),
        ),
      )
      .groupBy(stockItems.warehouseId);

    return { ...product, stockByWarehouse };
  }

  // ----------------------------------------------------------------
  // Create
  // ----------------------------------------------------------------

  async create(companyId: string, input: CreateProductInput) {
    // Uniqueness checks (mirrors old checkStockCode, checkAsin, checkEan)
    if (input.stockCode) {
      const existing = await this.db.query.products.findFirst({
        where: and(
          eq(products.companyId, companyId),
          eq(products.stockCode, input.stockCode),
          isNull(products.deletedAt),
        ),
      });
      if (existing) {
        throw new ProductValidationError(`Stock code "${input.stockCode}" already exists`);
      }
    }

    if (input.ean) {
      const existing = await this.db.query.products.findFirst({
        where: and(
          eq(products.companyId, companyId),
          eq(products.ean, input.ean),
          isNull(products.deletedAt),
        ),
      });
      if (existing) {
        throw new ProductValidationError(`EAN "${input.ean}" already exists`);
      }
    }

    const [product] = await this.db
      .insert(products)
      .values({
        companyId,
        name: input.name,
        stockCode: input.stockCode,
        manufacturerId: input.manufacturerId,
        manufacturerPartNumber: input.manufacturerPartNumber,
        description: input.description,
        expectedNextCost: input.expectedNextCost.toString(),
        minSellingPrice: input.minSellingPrice?.toString(),
        maxSellingPrice: input.maxSellingPrice?.toString(),
        ean: input.ean,
        productType: input.productType,
        requireSerialNumber: input.requireSerialNumber,
        requireBatchNumber: input.requireBatchNumber,
        weight: input.weight?.toString(),
        length: input.length?.toString(),
        width: input.width?.toString(),
        height: input.height?.toString(),
        countryOfOrigin: input.countryOfOrigin,
        hsCode: input.hsCode,
        supplierId: input.supplierId,
        defaultWarehouseId: input.defaultWarehouseId,
        marketplaceIdentifiers: input.marketplaceIdentifiers ?? null,
        // Storefront fields — all optional; pass through nullables and let DB defaults apply.
        groupId: input.groupId ?? null,
        colour: input.colour ?? null,
        colourHex: input.colourHex ?? null,
        slug: input.slug ?? null,
        shortDescription: input.shortDescription ?? null,
        longDescription: input.longDescription ?? null,
        heroImageUrl: input.heroImageUrl ?? null,
        galleryImageUrls: input.galleryImageUrls ?? null,
        seoTitle: input.seoTitle ?? null,
        seoDescription: input.seoDescription ?? null,
        seoKeywords: input.seoKeywords ?? null,
        ...(input.isPublished !== undefined ? { isPublished: input.isPublished } : {}),
        ...(input.sortOrderInGroup !== undefined ? { sortOrderInGroup: input.sortOrderInGroup } : {}),
      })
      .returning();

    return product;
  }

  // ----------------------------------------------------------------
  // Update
  // ----------------------------------------------------------------

  async update(id: string, companyId: string, input: UpdateProductInput) {
    const existing = await this.db.query.products.findFirst({
      where: and(eq(products.id, id), eq(products.companyId, companyId), isNull(products.deletedAt)),
    });
    if (!existing) return null;

    // Uniqueness checks on changed fields
    if (input.stockCode && input.stockCode !== existing.stockCode) {
      const dup = await this.db.query.products.findFirst({
        where: and(
          eq(products.companyId, companyId),
          eq(products.stockCode, input.stockCode),
          isNull(products.deletedAt),
        ),
      });
      if (dup && dup.id !== id) {
        throw new ProductValidationError(`Stock code "${input.stockCode}" already exists`);
      }
    }

    if (input.ean && input.ean !== existing.ean) {
      const dup = await this.db.query.products.findFirst({
        where: and(
          eq(products.companyId, companyId),
          eq(products.ean, input.ean),
          isNull(products.deletedAt),
        ),
      });
      if (dup && dup.id !== id) {
        throw new ProductValidationError(`EAN "${input.ean}" already exists`);
      }
    }

    // Build update payload — only include defined fields
    const updateData: Record<string, unknown> = { updatedAt: new Date() };
    if (input.name !== undefined) updateData.name = input.name;
    if (input.stockCode !== undefined) updateData.stockCode = input.stockCode;
    if (input.manufacturerId !== undefined) updateData.manufacturerId = input.manufacturerId;
    if (input.manufacturerPartNumber !== undefined) updateData.manufacturerPartNumber = input.manufacturerPartNumber;
    if (input.description !== undefined) updateData.description = input.description;
    if (input.expectedNextCost !== undefined) updateData.expectedNextCost = input.expectedNextCost.toString();
    if (input.minSellingPrice !== undefined) updateData.minSellingPrice = input.minSellingPrice.toString();
    if (input.maxSellingPrice !== undefined) updateData.maxSellingPrice = input.maxSellingPrice.toString();
    if (input.ean !== undefined) updateData.ean = input.ean;
    if (input.productType !== undefined) updateData.productType = input.productType;
    if (input.requireSerialNumber !== undefined) updateData.requireSerialNumber = input.requireSerialNumber;
    if (input.requireBatchNumber !== undefined) updateData.requireBatchNumber = input.requireBatchNumber;
    if (input.weight !== undefined) updateData.weight = input.weight?.toString();
    if (input.length !== undefined) updateData.length = input.length?.toString();
    if (input.width !== undefined) updateData.width = input.width?.toString();
    if (input.height !== undefined) updateData.height = input.height?.toString();
    if (input.countryOfOrigin !== undefined) updateData.countryOfOrigin = input.countryOfOrigin;
    if (input.hsCode !== undefined) updateData.hsCode = input.hsCode;
    if (input.supplierId !== undefined) updateData.supplierId = input.supplierId;
    if (input.defaultWarehouseId !== undefined) updateData.defaultWarehouseId = input.defaultWarehouseId;
    if (input.marketplaceIdentifiers !== undefined) updateData.marketplaceIdentifiers = input.marketplaceIdentifiers;
    // Storefront fields — only set when explicitly present in the input.
    if (input.groupId !== undefined) updateData.groupId = input.groupId;
    if (input.colour !== undefined) updateData.colour = input.colour;
    if (input.colourHex !== undefined) updateData.colourHex = input.colourHex;
    if (input.slug !== undefined) updateData.slug = input.slug;
    if (input.shortDescription !== undefined) updateData.shortDescription = input.shortDescription;
    if (input.longDescription !== undefined) updateData.longDescription = input.longDescription;
    if (input.heroImageUrl !== undefined) updateData.heroImageUrl = input.heroImageUrl;
    if (input.galleryImageUrls !== undefined) updateData.galleryImageUrls = input.galleryImageUrls;
    if (input.seoTitle !== undefined) updateData.seoTitle = input.seoTitle;
    if (input.seoDescription !== undefined) updateData.seoDescription = input.seoDescription;
    if (input.seoKeywords !== undefined) updateData.seoKeywords = input.seoKeywords;
    if (input.isPublished !== undefined) {
      updateData.isPublished = input.isPublished;
      // A person's choice wins over the end-of-life check's: it will not
      // bring back what they hide, nor re-hide what they publish today.
      updateData.retiredAt = null;
    }
    if (input.sortOrderInGroup !== undefined) updateData.sortOrderInGroup = input.sortOrderInGroup;
    if (input.endOfLife !== undefined && input.endOfLife !== existing.endOfLife) {
      updateData.endOfLife = input.endOfLife;
      updateData.endOfLifeReason = input.endOfLife ? 'manual' : null;
      updateData.endOfLifeAt = input.endOfLife ? new Date() : null;
    }

    const [updated] = await this.db
      .update(products)
      .set(updateData)
      .where(and(eq(products.id, id), eq(products.companyId, companyId)))
      .returning();

    // No longer end of life: if the check had hidden it, it goes back on sale now.
    if (updated && input.endOfLife === false && input.isPublished === undefined && updated.retiredAt) {
      await reviveRetired(this.db as unknown as DbTx, [id]);
      return this.db.query.products.findFirst({ where: eq(products.id, id) });
    }
    return updated;
  }

  // ----------------------------------------------------------------
  // Soft Delete
  // ----------------------------------------------------------------

  async delete(id: string, companyId: string): Promise<boolean> {
    const result = await this.db
      .update(products)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(products.id, id), eq(products.companyId, companyId), isNull(products.deletedAt)));

    return (result.rowCount ?? 0) > 0;
  }

  // ----------------------------------------------------------------
  // Images
  // ----------------------------------------------------------------

  /**
   * Rewrite products.hero_image_url + gallery_image_urls from product_images.
   *
   * The storefront reads those two denormalised columns; product_images is what
   * the admin Images tab edits. Nothing kept them in step, so adding an image
   * returned 201 and changed nothing a customer could see. Every mutation of
   * product_images now ends here.
   *
   * Hero is the lowest-priority image; the gallery is every image in priority
   * order, hero included, which is the shape the PDP already renders.
   */
  private async syncImageColumns(productId: string, tx: DbTx | typeof this.db = this.db): Promise<void> {
    const rows = await tx
      .select({ imageUrl: productImages.imageUrl })
      .from(productImages)
      .where(and(eq(productImages.productId, productId), isNull(productImages.deletedAt)))
      .orderBy(asc(productImages.priority), asc(productImages.createdAt));

    const urls = rows.map((r) => r.imageUrl);
    await tx
      .update(products)
      .set({
        heroImageUrl: urls[0] ?? null,
        galleryImageUrls: urls.length > 0 ? urls : null,
        updatedAt: new Date(),
      })
      .where(eq(products.id, productId));
  }

  /**
   * Seed product_images from the denormalised columns the first time a product
   * is edited through the Images tab.
   *
   * Catalogue imports write hero/gallery directly and never create
   * product_images rows, so without this the first added image would become the
   * product's ONLY image — silently discarding the imported artwork the moment
   * an operator added a second picture.
   */
  private async backfillImagesFromColumns(productId: string, tx: DbTx): Promise<void> {
    const existing = await tx
      .select({ id: productImages.id })
      .from(productImages)
      .where(and(eq(productImages.productId, productId), isNull(productImages.deletedAt)))
      .limit(1);
    if (existing.length > 0) return;

    const [product] = await tx
      .select({ hero: products.heroImageUrl, gallery: products.galleryImageUrls })
      .from(products)
      .where(eq(products.id, productId))
      .limit(1);
    if (!product) return;

    // Gallery already contains the hero in imported data; de-duplicate so the
    // backfill doesn't create the same picture twice.
    const seeded = [product.hero, ...(product.gallery ?? [])].filter(
      (u): u is string => typeof u === 'string' && u.length > 0,
    );
    const unique = [...new Set(seeded)];
    if (unique.length === 0) return;

    await tx
      .insert(productImages)
      .values(unique.map((imageUrl, i) => ({ productId, imageUrl, priority: i })));
  }

  async addImage(productId: string, imageUrl: string, priority: number) {
    return this.db.transaction(async (tx) => {
      await this.backfillImagesFromColumns(productId, tx);
      const [image] = await tx
        .insert(productImages)
        .values({ productId, imageUrl, priority })
        .returning();
      await this.syncImageColumns(productId, tx);
      return image;
    });
  }

  async removeImage(imageId: string) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ productId: productImages.productId })
        .from(productImages)
        .where(and(eq(productImages.id, imageId), isNull(productImages.deletedAt)))
        .limit(1);
      if (!row) return false;

      await tx
        .update(productImages)
        .set({ deletedAt: new Date() })
        .where(eq(productImages.id, imageId));
      await this.syncImageColumns(row.productId, tx);
      return true;
    });
  }

  async getImages(productId: string) {
    return this.db.query.productImages.findMany({
      where: and(eq(productImages.productId, productId), isNull(productImages.deletedAt)),
      orderBy: (i, { asc }) => [asc(i.priority)],
    });
  }

  // ----------------------------------------------------------------
  // Stock Level Summary (aggregate across warehouses)
  // ----------------------------------------------------------------

  async getStockLevel(productId: string, companyId: string) {
    const rows = await this.db
      .select({
        warehouseId: stockItems.warehouseId,
        status: stockItems.status,
        totalQty: sql<number>`sum(${stockItems.quantity})`,
        totalValue: sql<number>`sum(cast(${stockItems.value} as numeric) * ${stockItems.quantity})`,
      })
      .from(stockItems)
      .where(
        and(
          eq(stockItems.productId, productId),
          eq(stockItems.companyId, companyId),
          isNull(stockItems.deletedAt),
        ),
      )
      .groupBy(stockItems.warehouseId, stockItems.status);

    return rows;
  }
}

// ----------------------------------------------------------------
// Custom error
// ----------------------------------------------------------------

export class ProductValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProductValidationError';
  }
}

// ================================================================
// ProductGroupService — minimal CRUD for the productGroups table.
// Used by the storefront seed script in this prompt; the admin SPA
// content-management UI lands in Prompt 6.
// ================================================================

export class ProductGroupService {
  private db = getDb();

  async list(companyId: string) {
    return this.db.query.productGroups.findMany({
      where: and(eq(productGroups.companyId, companyId), isNull(productGroups.deletedAt)),
      orderBy: (g, { asc }) => [asc(g.sortOrder), asc(g.name)],
    });
  }

  async getById(id: string, companyId: string) {
    return this.db.query.productGroups.findFirst({
      where: and(
        eq(productGroups.id, id),
        eq(productGroups.companyId, companyId),
        isNull(productGroups.deletedAt),
      ),
      with: { products: true },
    });
  }

  async create(companyId: string, input: CreateProductGroupInput) {
    const [group] = await this.db
      .insert(productGroups)
      .values({
        companyId,
        name: input.name,
        description: input.description ?? null,
        groupType: input.groupType ?? null,
        slug: input.slug ?? null,
        shortDescription: input.shortDescription ?? null,
        longDescription: input.longDescription ?? null,
        heroImageUrl: input.heroImageUrl ?? null,
        galleryImageUrls: input.galleryImageUrls ?? null,
        seoTitle: input.seoTitle ?? null,
        seoDescription: input.seoDescription ?? null,
        seoKeywords: input.seoKeywords ?? null,
        ...(input.isPublished !== undefined ? { isPublished: input.isPublished } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      })
      .returning();
    return group;
  }

  async update(id: string, companyId: string, input: UpdateProductGroupInput) {
    const updateData: Record<string, unknown> = { updatedAt: new Date() };
    if (input.name !== undefined) updateData.name = input.name;
    if (input.description !== undefined) updateData.description = input.description;
    if (input.groupType !== undefined) updateData.groupType = input.groupType;
    if (input.slug !== undefined) updateData.slug = input.slug;
    if (input.shortDescription !== undefined) updateData.shortDescription = input.shortDescription;
    if (input.longDescription !== undefined) updateData.longDescription = input.longDescription;
    if (input.heroImageUrl !== undefined) updateData.heroImageUrl = input.heroImageUrl;
    if (input.galleryImageUrls !== undefined) updateData.galleryImageUrls = input.galleryImageUrls;
    if (input.seoTitle !== undefined) updateData.seoTitle = input.seoTitle;
    if (input.seoDescription !== undefined) updateData.seoDescription = input.seoDescription;
    if (input.seoKeywords !== undefined) updateData.seoKeywords = input.seoKeywords;
    if (input.isPublished !== undefined) updateData.isPublished = input.isPublished;
    if (input.sortOrder !== undefined) updateData.sortOrder = input.sortOrder;

    const [updated] = await this.db
      .update(productGroups)
      .set(updateData)
      .where(
        and(
          eq(productGroups.id, id),
          eq(productGroups.companyId, companyId),
          isNull(productGroups.deletedAt),
        ),
      )
      .returning();
    return updated ?? null;
  }

  /** Soft-delete (sets deleted_at). Products linked via group_id keep their
   *  group_id pointing at the soft-deleted row — operators can re-publish a
   *  group later without re-linking variants if the group is restored. */
  async delete(id: string, companyId: string): Promise<boolean> {
    const result = await this.db
      .update(productGroups)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(productGroups.id, id),
          eq(productGroups.companyId, companyId),
          isNull(productGroups.deletedAt),
        ),
      );
    return (result.rowCount ?? 0) > 0;
  }
}
