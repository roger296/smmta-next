/**
 * Listing rules (docs/ebay/SPEC.md § Listing rules; decisions B6, B8). Pure.
 *
 * A product passes when any active rule passes. Thresholds are "over": stock
 * of 10 does not pass "over 10". Price is the VAT-inclusive channel price and
 * must be under the rule's maximum. A drop-ship rule also needs a supplier
 * stock figure younger than its snapshot age.
 *
 * Hysteresis: a product already listed is not withdrawn because its stock fell
 * below a threshold, or because its supplier figure aged; its quantity simply
 * follows stock down to zero. Price and narrowing still apply.
 */

export interface ListingRule {
  id: string;
  name: string;
  source: 'warehouse' | 'supplier';
  minFreeStock: number;
  maxPrice: number | null;
  minPrice: number | null;
  maxSnapshotAgeHours: number | null;
  storeChannelId: string | null;
  supplierId: string | null;
  categoryId: string | null;
  brand: string | null;
  isActive: boolean;
}

export interface RuleFacts {
  warehouseFreeStock: number;
  supplierFreeStock: number;
  /** VAT-inclusive channel price; null when the product is not offered on the channel. */
  price: number | null;
  /** Age in hours of the freshest supplier figure that has stock; null when none. */
  supplierSnapshotAgeHours: number | null;
  storeChannelIds: string[];
  supplierIds: string[];
  categoryIds: string[];
  brand: string | null;
  alreadyListed: boolean;
}

export type RuleOutcome = { passes: boolean; ruleId: string | null; reason: string };

export function rulePasses(rule: ListingRule, f: RuleFacts): boolean {
  if (!rule.isActive) return false;
  if (f.price === null) return false;
  if (rule.maxPrice !== null && !(f.price < rule.maxPrice)) return false;
  if (rule.minPrice !== null && !(f.price >= rule.minPrice)) return false;
  if (rule.storeChannelId && !f.storeChannelIds.includes(rule.storeChannelId)) return false;
  if (rule.supplierId && !f.supplierIds.includes(rule.supplierId)) return false;
  if (rule.categoryId && !f.categoryIds.includes(rule.categoryId)) return false;
  if (rule.brand && (f.brand ?? '').trim().toLowerCase() !== rule.brand.trim().toLowerCase()) return false;
  const stock = rule.source === 'warehouse' ? f.warehouseFreeStock : f.supplierFreeStock;
  if (f.alreadyListed) return true; // hysteresis: stock and snapshot age no longer decide
  if (!(stock > rule.minFreeStock)) return false;
  if (rule.source === 'supplier' && rule.maxSnapshotAgeHours !== null) {
    if (f.supplierSnapshotAgeHours === null || !(f.supplierSnapshotAgeHours < rule.maxSnapshotAgeHours)) return false;
  }
  return true;
}

export function evaluateRules(rules: ListingRule[], f: RuleFacts): RuleOutcome {
  for (const r of rules) if (rulePasses(r, f)) return { passes: true, ruleId: r.id, reason: `meets "${r.name}"` };
  const active = rules.filter((r) => r.isActive);
  if (active.length === 0) return { passes: false, ruleId: null, reason: 'no active listing rule' };
  if (f.price === null) return { passes: false, ruleId: null, reason: 'not offered on the eBay channel' };
  return { passes: false, ruleId: null, reason: 'meets no listing rule' };
}

/** The two rules every eBay channel starts with (B6, B8). */
export const DEFAULT_RULES: Array<Omit<ListingRule, 'id' | 'isActive'> & { seedKey: string }> = [
  { seedKey: 'warehouse-default', name: 'Warehouse', source: 'warehouse', minFreeStock: 2, maxPrice: 50, minPrice: null, maxSnapshotAgeHours: null, storeChannelId: null, supplierId: null, categoryId: null, brand: null },
  { seedKey: 'dropship-default', name: 'Drop-ship', source: 'supplier', minFreeStock: 10, maxPrice: 50, minPrice: null, maxSnapshotAgeHours: 12, storeChannelId: null, supplierId: null, categoryId: null, brand: null },
];
