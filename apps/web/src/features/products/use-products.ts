import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import { createResourceHooks } from '../_shared/create-resource-hooks';
import type { Product, ProductImage, StockLevel } from '@/lib/api-types';

export interface ProductListQuery {
  page?: number;
  pageSize?: number;
  search?: string;
  categoryId?: string;
  manufacturerId?: string;
  productType?: 'PHYSICAL' | 'SERVICE';
  supplierId?: string;
}

export interface CreateProductInput {
  name: string;
  stockCode?: string;
  manufacturerId?: string;
  manufacturerPartNumber?: string;
  description?: string;
  expectedNextCost?: number;
  minSellingPrice?: number;
  maxSellingPrice?: number;
  ean?: string;
  productType?: 'PHYSICAL' | 'SERVICE';
  requireSerialNumber?: boolean;
  requireBatchNumber?: boolean;
  weight?: number;
  countryOfOrigin?: string;
  hsCode?: string;
  supplierId?: string;
  defaultWarehouseId?: string;
  // Storefront fields. All optional — set them via the Storefront tab.
  groupId?: string | null;
  colour?: string | null;
  colourHex?: string | null;
  slug?: string | null;
  shortDescription?: string | null;
  longDescription?: string | null;
  heroImageUrl?: string | null;
  galleryImageUrls?: string[] | null;
  seoTitle?: string | null;
  seoDescription?: string | null;
  seoKeywords?: string[] | null;
  isPublished?: boolean;
  sortOrderInGroup?: number;
  endOfLife?: boolean;
}

const base = createResourceHooks<Product, CreateProductInput, Partial<CreateProductInput>, ProductListQuery>({
  basePath: '/products',
  queryKey: 'products',
});

export const productKeys = base.keys;
export const useProductsList = base.useList;
export const useProduct = base.useOne;
export const useCreateProduct = base.useCreate;
export const useUpdateProduct = base.useUpdate;
export const useDeleteProduct = base.useDelete;

// ============================================================
// Stock levels per product
// ============================================================

export function useProductStockLevel(productId: string | undefined) {
  return useQuery<StockLevel[]>({
    queryKey: ['products', 'detail', productId, 'stock-level'],
    queryFn: () => apiFetch<StockLevel[]>(`/products/${productId}/stock-level`),
    enabled: !!productId,
  });
}

// ============================================================
// Images
// ============================================================

export function useProductImages(productId: string | undefined) {
  return useQuery<ProductImage[]>({
    queryKey: ['products', 'detail', productId, 'images'],
    queryFn: () => apiFetch<ProductImage[]>(`/products/${productId}/images`),
    enabled: !!productId,
  });
}

export function useAddProductImage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      productId,
      input,
    }: {
      productId: string;
      input: { imageUrl: string; priority?: number };
    }) =>
      apiFetch<ProductImage>(`/products/${productId}/images`, { method: 'POST', body: input }),
    onSuccess: (_data, { productId }) => {
      qc.invalidateQueries({ queryKey: ['products', 'detail', productId, 'images'] });
      qc.invalidateQueries({ queryKey: ['products', 'detail', productId] });
    },
  });
}

/**
 * Uploads a file from the operator's disk. The URL form assumes the picture is
 * already hosted somewhere; a photograph taken of the actual stock is not, so
 * without this the common case had no route in at all.
 */
export function useUploadProductImage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      productId,
      file,
      priority,
    }: {
      productId: string;
      file: File;
      priority?: number;
    }) => {
      const form = new FormData();
      form.append('file', file);
      return apiFetch<ProductImage>(`/products/${productId}/images/upload`, {
        method: 'POST',
        body: form,
        searchParams: { priority: priority ?? 0 },
      });
    },
    onSuccess: (_data, { productId }) => {
      qc.invalidateQueries({ queryKey: ['products', 'detail', productId, 'images'] });
      // The upload rewrites products.hero_image_url too, so the detail record
      // the rest of the page is showing is now stale.
      qc.invalidateQueries({ queryKey: ['products', 'detail', productId] });
    },
  });
}

export function useDeleteProductImage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ productId, imageId }: { productId: string; imageId: string }) =>
      apiFetch<void>(`/products/${productId}/images/${imageId}`, { method: 'DELETE' }),
    onSuccess: (_data, { productId }) => {
      qc.invalidateQueries({ queryKey: ['products', 'detail', productId, 'images'] });
      qc.invalidateQueries({ queryKey: ['products', 'detail', productId] });
    },
  });
}

// ============================================================
// Category assignment
// ============================================================

export function useAssignCategoryToProduct() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ categoryId, productId }: { categoryId: string; productId: string }) =>
      apiFetch<void>(`/categories/${categoryId}/products/${productId}`, { method: 'POST' }),
    onSuccess: (_data, { productId }) => {
      qc.invalidateQueries({ queryKey: ['products', 'detail', productId] });
    },
  });
}

export function useRemoveCategoryFromProduct() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ categoryId, productId }: { categoryId: string; productId: string }) =>
      apiFetch<void>(`/categories/${categoryId}/products/${productId}`, { method: 'DELETE' }),
    onSuccess: (_data, { productId }) => {
      qc.invalidateQueries({ queryKey: ['products', 'detail', productId] });
    },
  });
}

// ── CSV import ──────────────────────────────────────────────────

export interface ProductImportProblem {
  line: number;
  stockCode: string | null;
  kind: 'skipped' | 'failed';
  message: string;
}

export interface ProductImportResult {
  rows: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  groupsCreated: number;
  manufacturersCreated: number;
  problems: ProductImportProblem[];
}

export function useProductsImport() {
  const qc = useQueryClient();
  return useMutation<ProductImportResult, Error, { csvText: string; updateExisting: boolean }>({
    mutationFn: (body) => apiFetch<ProductImportResult>('/products/import-csv', { method: 'POST', body }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['product-groups'] });
      qc.invalidateQueries({ queryKey: ['manufacturers'] });
    },
  });
}
