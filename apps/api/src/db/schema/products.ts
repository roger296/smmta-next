import { pgTable, varchar, decimal, boolean, integer, text, uuid, jsonb, doublePrecision, index, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { pk, companyId, auditTimestamps, oldId, productTypeEnum, stockItemStatusEnum } from './common.js';
import { categories, manufacturers, warehouses } from './reference.js';
import { stockReservations } from './storefront.js';

// ============================================================
// Products
// ------------------------------------------------------------
// Storefront convention: products with the same `group_id` are
// colour variants of the same item. `group_id` may be NULL for
// standalone products that are not part of any group.
// ============================================================

export const products = pgTable(
  'products',
  {
    id: pk(),
    companyId: companyId(),
    name: varchar('name', { length: 500 }).notNull(),
    stockCode: varchar('stock_code', { length: 100 }),
    manufacturerId: uuid('manufacturer_id').references(() => manufacturers.id),
    manufacturerPartNumber: varchar('manufacturer_part_number', { length: 100 }),
    description: text('description'),
    expectedNextCost: decimal('expected_next_cost', { precision: 18, scale: 2 }).default('0'),
    minSellingPrice: decimal('min_selling_price', { precision: 18, scale: 2 }),
    maxSellingPrice: decimal('max_selling_price', { precision: 18, scale: 2 }),
    // Pre-order / carton pricing (New Filament Store, SPEC §14.3, §15.3).
    // carton_size = units per master carton (null/1 = no carton tier).
    // landed_cost_pence = fully-landed unit cost in integer pence; the base of
    // the pricing-engine floor (Prompt 5). Kept as pence (spec money rule)
    // even though legacy price columns above are decimal pounds.
    cartonSize: integer('carton_size'),
    landedCostPence: integer('landed_cost_pence'),
    ean: varchar('ean', { length: 50 }),
    /** Maker's brand as the supplier states it, e.g. "AWDis Just Hoods" or
     *  "Uneek Clothing". Google Merchant Centre needs a brand plus a barcode
     *  or part number for clothing, so the importers carry it through. */
    brand: varchar('brand', { length: 120 }),
    productType: productTypeEnum('product_type').notNull().default('PHYSICAL'),
    requireSerialNumber: boolean('require_serial_number').notNull().default(false),
    requireBatchNumber: boolean('require_batch_number').notNull().default(false),
    weight: decimal('weight', { precision: 10, scale: 3 }),
    length: decimal('length', { precision: 10, scale: 2 }),
    width: decimal('width', { precision: 10, scale: 2 }),
    height: decimal('height', { precision: 10, scale: 2 }),
    countryOfOrigin: varchar('country_of_origin', { length: 3 }),
    hsCode: varchar('hs_code', { length: 20 }),
    supplierId: uuid('supplier_id'),
    defaultWarehouseId: uuid('default_warehouse_id').references(() => warehouses.id),
    marketplaceIdentifiers: jsonb('marketplace_identifiers').$type<{
      sellerSkus?: string[];
      asins?: string[];
      fnskus?: string[];
      shopifyProductId?: string;
      ebayItemId?: string;
      etsyListingId?: string;
    }>(),
    // Storefront fields ------------------------------------------------
    /** FK to product_groups. Nullable: a product with group_id = NULL is a standalone
     *  product (not part of any group). Products with the same group_id are colour
     *  variants of the same item. */
    groupId: uuid('group_id').references(() => productGroups.id),
    colour: varchar('colour', { length: 80 }),
    colourHex: varchar('colour_hex', { length: 7 }),
    slug: varchar('slug', { length: 200 }),
    shortDescription: varchar('short_description', { length: 280 }),
    longDescription: text('long_description'),
    heroImageUrl: varchar('hero_image_url', { length: 500 }),
    galleryImageUrls: jsonb('gallery_image_urls').$type<string[]>(),
    seoTitle: varchar('seo_title', { length: 70 }),
    seoDescription: varchar('seo_description', { length: 160 }),
    seoKeywords: jsonb('seo_keywords').$type<string[]>(),
    isPublished: boolean('is_published').notNull().default(false),
    /** A headline product (a new material, a big-name brand): its new-product
     *  alert may skip the 7-day marketing gap once (docs/email). */
    hero: boolean('hero').notNull().default(false),
    sortOrderInGroup: integer('sort_order_in_group').notNull().default(0),
    /** Free-form per-vertical attributes. Filament Store uses
     *  `{ colour }`; Clothes Shop uses `{ size, colour }`. The
     *  storefront variant-selector reads `productGroups.attributeAxes`
     *  to know which axes to render and resolves the matching product
     *  by exact-match against this object. */
    attributes: jsonb('attributes').$type<Record<string, string>>(),
    /** Hierarchical category this product belongs to. Assigned by
     *  `assign-categories.ts` via rules in `category-mapping.ts`.
     *  Nullable so the backfill can run lazily; unassigned products
     *  fall into the hidden `uncategorised` bucket via the same
     *  script. `on delete set null` so deleting a category doesn't
     *  cascade-delete products (which would be catastrophic). */
    categoryId: uuid('category_id').references(() => categories.id, { onDelete: 'set null' }),
    /** When the supplier's image licence expires. Imported alongside
     *  the image URL from Ralawise's CSV (column 53). A future
     *  scheduled task can warn / hide products whose images are about
     *  to stop loading. Nullable: legacy products + non-image-licensed
     *  suppliers leave this NULL. */
    imageLicenceExpiresAt: timestamp('image_licence_expires_at', { withTimezone: true }),
    /** End of life: no more will be bought. The product stays on sale until
     *  our warehouse and every supplier have none left; then the daily
     *  `end-of-life-check` hides it (retired_at). Stock coming back brings it
     *  back. The record is never deleted (modules/products/end-of-life.ts). */
    endOfLife: boolean('end_of_life').notNull().default(false),
    /** Who flagged it: 'supplier_discontinued' (an importer, which clears it
     *  again if the supplier relists the line) or 'manual' (a person). */
    endOfLifeReason: varchar('end_of_life_reason', { length: 40 }),
    endOfLifeAt: timestamp('end_of_life_at', { withTimezone: true }),
    /** Set when the end-of-life check hid this product (is_published=false),
     *  so only products it hid are ever brought back by it. */
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    // ------------------------------------------------------------------
    oldId: oldId(),
    ...auditTimestamps,
  },
  (t) => ({
    productsCompanySlugUnq: uniqueIndex('products_company_id_slug_unq').on(t.companyId, t.slug),
    productsGroupIdIdx: index('products_group_id_idx').on(t.groupId),
    // eBay's hourly evaluate reads products changed since its last run.
    productsUpdatedAtIdx: index('products_updated_at_idx').on(t.updatedAt),
    // The daily end-of-life check reads only flagged or retired products.
    productsEndOfLifeIdx: index('products_end_of_life_idx')
      .on(t.endOfLife)
      .where(sql`${t.endOfLife} OR ${t.retiredAt} IS NOT NULL`),
  }),
);

// ============================================================
// Product Images
// ============================================================

export const productImages = pgTable('product_images', {
  id: pk(),
  productId: uuid('product_id').notNull().references(() => products.id),
  imageUrl: varchar('image_url', { length: 500 }).notNull(),
  priority: integer('priority').notNull().default(0),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Product Category Mappings
// ============================================================

export const productCategoryMappings = pgTable('product_category_mappings', {
  id: pk(),
  productId: uuid('product_id').notNull().references(() => products.id),
  categoryId: uuid('category_id').notNull().references(() => categories.id),
  ...auditTimestamps,
});

// ============================================================
// Product Groups
// ============================================================

/**
 * How a supplier classifies a range, captured at import so
 * assign-categories can place it in our taxonomy. Free text, as the
 * supplier wrote it: e.g. Ralawise's Product Type "Hoodies", its
 * pipe-separated Categorisation, Gender "Unisex", Age Group "Kids".
 */
export interface CategoryHints {
  productType?: string | null;
  categorisation?: string | null;
  gender?: string | null;
  ageGroup?: string | null;
}

export const productGroups = pgTable(
  'product_groups',
  {
    id: pk(),
    companyId: companyId(),
    name: varchar('name', { length: 200 }).notNull(),
    description: text('description'),
    groupType: varchar('group_type', { length: 50 }),
    // Storefront fields ------------------------------------------------
    slug: varchar('slug', { length: 200 }),
    shortDescription: varchar('short_description', { length: 280 }),
    longDescription: text('long_description'),
    heroImageUrl: varchar('hero_image_url', { length: 500 }),
    galleryImageUrls: jsonb('gallery_image_urls').$type<string[]>(),
    seoTitle: varchar('seo_title', { length: 70 }),
    seoDescription: varchar('seo_description', { length: 160 }),
    seoKeywords: jsonb('seo_keywords').$type<string[]>(),
    isPublished: boolean('is_published').notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    /** Which attribute keys this group's variants vary along. Filament
     *  uses `['colour']`; Clothes Shop uses `['size', 'colour']`. The
     *  storefront variant-selector renders one selector per axis. */
    attributeAxes: text('attribute_axes').array(),
    /** The supplier's own classification of the range. Null for ranges
     *  not imported from a supplier, or imported before this existed. */
    categoryHints: jsonb('category_hints').$type<CategoryHints>(),
    /** Set when the end-of-life check hid the whole range because every
     *  variant in it was retired; cleared when one comes back. */
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    // ------------------------------------------------------------------
    oldId: oldId(),
    ...auditTimestamps,
  },
  (t) => ({
    productGroupsCompanySlugUnq: uniqueIndex('product_groups_company_id_slug_unq').on(
      t.companyId,
      t.slug,
    ),
  }),
);

// ============================================================
// Stock Items
// ------------------------------------------------------------
// `reservation_id` is the back-link from a held stock unit to its
// row in `stock_reservations` (defined in storefront.ts). It is set
// only while the item is in the RESERVED status; cleared on release
// or when the reservation is converted to an ALLOCATED order.
// ============================================================

export const stockItems = pgTable('stock_items', {
  id: pk(),
  companyId: companyId(),
  productId: uuid('product_id').notNull().references(() => products.id),
  serialNumber: varchar('serial_number', { length: 100 }),
  batchId: varchar('batch_id', { length: 100 }),
  warehouseId: uuid('warehouse_id').notNull().references(() => warehouses.id),
  locationIsle: varchar('location_isle', { length: 50 }),
  locationShelf: varchar('location_shelf', { length: 50 }),
  locationBin: varchar('location_bin', { length: 50 }),
  quantity: doublePrecision('quantity').notNull().default(1),
  status: stockItemStatusEnum('status').notNull().default('IN_STOCK'),
  bookedInDate: varchar('booked_in_date', { length: 10 }), // YYYY-MM-DD
  bookedOutDate: varchar('booked_out_date', { length: 10 }),
  purchaseOrderId: uuid('purchase_order_id'),
  salesOrderId: uuid('sales_order_id'),
  /**
   * When this unit was scanned onto its order at despatch. Only serial-tracked
   * units are scanned; an order cannot ship until each of them has been. Cleared
   * when the unit leaves the order.
   */
  scannedAt: timestamp('scanned_at', { withTimezone: true }),
  scannedBy: uuid('scanned_by'),
  /** FK to stock_reservations.id — populated only while status='RESERVED'. */
  reservationId: uuid('reservation_id').references(() => stockReservations.id),
  value: decimal('value', { precision: 18, scale: 2 }).default('0'),
  currencyCode: varchar('currency_code', { length: 3 }).default('GBP'),
  oldId: oldId(),
  ...auditTimestamps,
}, (t) => ({
  // A serial number identifies one live unit of a product, whatever its case.
  // The backstop for two people booking in the same serial at the same moment.
  stockItemsProductSerialUnq: uniqueIndex('stock_items_product_serial_unq')
    .on(t.companyId, t.productId, sql`lower(${t.serialNumber})`)
    .where(sql`${t.serialNumber} IS NOT NULL AND ${t.deletedAt} IS NULL`),
  // Free stock per product (eBay quantities, storefront availability) and
  // "what changed since" (eBay's hourly evaluate): found scanning in the
  // eBay load test (docs/ebay/BUILD_LOG.md, section 11).
  stockItemsProductStatusIdx: index('stock_items_product_status_idx').on(t.productId, t.status),
  stockItemsUpdatedAtIdx: index('stock_items_updated_at_idx').on(t.updatedAt),
}));

// ============================================================
// Pallets
// ============================================================

export const pallets = pgTable('pallets', {
  id: pk(),
  companyId: companyId(),
  productId: uuid('product_id').references(() => products.id),
  productSku: varchar('product_sku', { length: 100 }),
  palletSerialNo: varchar('pallet_serial_no', { length: 100 }),
  itemCount: integer('item_count').default(0),
  isAvailable: boolean('is_available').notNull().default(true),
  orderId: uuid('order_id'),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Relations
// ============================================================

export const productsRelations = relations(products, ({ one, many }) => ({
  manufacturer: one(manufacturers, { fields: [products.manufacturerId], references: [manufacturers.id] }),
  group: one(productGroups, { fields: [products.groupId], references: [productGroups.id] }),
  images: many(productImages),
  categoryMappings: many(productCategoryMappings),
  stockItems: many(stockItems),
}));

export const productGroupsRelations = relations(productGroups, ({ many }) => ({
  products: many(products),
}));

export const productImagesRelations = relations(productImages, ({ one }) => ({
  product: one(products, { fields: [productImages.productId], references: [products.id] }),
}));

export const stockItemsRelations = relations(stockItems, ({ one }) => ({
  product: one(products, { fields: [stockItems.productId], references: [products.id] }),
  warehouse: one(warehouses, { fields: [stockItems.warehouseId], references: [warehouses.id] }),
  reservation: one(stockReservations, {
    fields: [stockItems.reservationId],
    references: [stockReservations.id],
  }),
}));

export const productCategoryMappingsRelations = relations(productCategoryMappings, ({ one }) => ({
  product: one(products, { fields: [productCategoryMappings.productId], references: [products.id] }),
  category: one(categories, { fields: [productCategoryMappings.categoryId], references: [categories.id] }),
}));
