/**
 * Listing scope (docs/ebay/SPEC.md § Listing scope; decision B2). Pure.
 *
 * Levels, most specific first: product, group, brand, category, supplier,
 * store, everything. The first level with a matching entry decides; at that
 * level an exclusion beats an inclusion. No matching entry anywhere means the
 * product is NOT in scope: scope is opt-in, unlike the storefronts' "no
 * product_channels rows means everywhere".
 */

export const SCOPE_LEVELS = ['product', 'group', 'brand', 'category', 'supplier', 'store', 'everything'] as const;
export type ScopeLevel = (typeof SCOPE_LEVELS)[number];

export interface ScopeEntry {
  level: ScopeLevel;
  refId: string;
  action: 'include' | 'exclude';
  isActive?: boolean;
}

export interface ScopeFacts {
  productId: string;
  groupId: string | null;
  brand: string | null;
  /** The product's category and its parent (two tiers): a category entry covers its sub-categories. */
  categoryIds: string[];
  /** Suppliers mapped to the product (active supplier_products, or products.supplier_id). */
  supplierIds: string[];
  /** Storefront channels the product is offered on, by the storefronts' own rules. */
  storeChannelIds: string[];
}

export type ScopeDecision = { inScope: boolean; level: ScopeLevel | null; action: 'include' | 'exclude' | null };

function refsAt(level: ScopeLevel, f: ScopeFacts): string[] {
  switch (level) {
    case 'product':
      return [f.productId];
    case 'group':
      return f.groupId ? [f.groupId] : [];
    case 'brand':
      return f.brand ? [f.brand.trim().toLowerCase()] : [];
    case 'category':
      return f.categoryIds;
    case 'supplier':
      return f.supplierIds;
    case 'store':
      return f.storeChannelIds;
    case 'everything':
      return [''];
  }
}

export function resolveScope(facts: ScopeFacts, entries: ScopeEntry[]): ScopeDecision {
  const active = entries.filter((e) => e.isActive !== false);
  for (const level of SCOPE_LEVELS) {
    const refs = new Set(refsAt(level, facts));
    if (refs.size === 0) continue;
    const hits = active.filter((e) => e.level === level && refs.has(level === 'brand' ? e.refId.trim().toLowerCase() : e.refId));
    if (hits.length === 0) continue;
    if (hits.some((h) => h.action === 'exclude')) return { inScope: false, level, action: 'exclude' };
    return { inScope: true, level, action: 'include' };
  }
  return { inScope: false, level: null, action: null };
}
