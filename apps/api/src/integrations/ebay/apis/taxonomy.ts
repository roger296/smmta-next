/**
 * Taxonomy API (commerce/taxonomy/v1) and Metadata API (sell/metadata/v1):
 * category suggestions, item specifics, and the site's shipping services.
 * From docs/ebay/reference/commerce_taxonomy_v1_oas3.json and sell_metadata_v1_oas3.json.
 */
import type { EbayCallContext, EbayCategorySuggestion, EbayItemAspect } from '../ebay.types.js';
import { EbayMalformedReplyError } from '../errors.js';
import type { RestTransport } from '../rest-transport.js';

interface RawAspect {
  localizedAspectName?: string;
  aspectConstraint?: {
    aspectRequired?: boolean;
    aspectUsage?: string;
    aspectMode?: string;
    aspectEnabledForVariations?: boolean;
    itemToAspectCardinality?: string;
  };
  aspectValues?: Array<{ localizedValue?: string }>;
}

export function mapAspect(a: RawAspect): EbayItemAspect {
  const c = a.aspectConstraint ?? {};
  return {
    name: a.localizedAspectName ?? '',
    required: c.aspectRequired === true,
    usage: c.aspectRequired ? 'REQUIRED' : (c.aspectUsage ?? 'OPTIONAL'),
    mode: c.aspectMode ?? 'FREE_TEXT',
    enabledForVariations: c.aspectEnabledForVariations === true,
    cardinality: c.itemToAspectCardinality ?? 'SINGLE',
    values: (a.aspectValues ?? []).map((v) => v.localizedValue ?? '').filter(Boolean),
  };
}

export class TaxonomyApi {
  constructor(private readonly rest: RestTransport) {}

  async getDefaultCategoryTreeId(ctx: EbayCallContext): Promise<string> {
    const res = await this.rest.request<{ categoryTreeId?: string }>({ api: 'taxonomy', method: 'GET', path: '/get_default_category_tree_id', query: { marketplace_id: ctx.marketplaceId }, ctx });
    if (!res.body?.categoryTreeId) throw new EbayMalformedReplyError('taxonomy', 'no categoryTreeId');
    return res.body.categoryTreeId;
  }

  async getCategorySuggestions(ctx: EbayCallContext, treeId: string, query: string): Promise<EbayCategorySuggestion[]> {
    const res = await this.rest.request<{
      categorySuggestions?: Array<{ category?: { categoryId?: string; categoryName?: string }; categoryTreeNodeAncestors?: Array<{ categoryName?: string; categoryTreeNodeLevel?: number }> }>;
    }>({ api: 'taxonomy', method: 'GET', path: `/category_tree/${encodeURIComponent(treeId)}/get_category_suggestions`, query: { q: query }, ctx, notFoundAsNull: true });
    return (res.body?.categorySuggestions ?? [])
      .filter((s) => s.category?.categoryId)
      .map((s) => ({
        categoryId: s.category!.categoryId!,
        categoryName: s.category!.categoryName ?? '',
        path: [...(s.categoryTreeNodeAncestors ?? [])]
          .sort((a, b) => (a.categoryTreeNodeLevel ?? 0) - (b.categoryTreeNodeLevel ?? 0))
          .map((a) => a.categoryName ?? ''),
      }));
  }

  async getItemAspectsForCategory(ctx: EbayCallContext, treeId: string, categoryId: string): Promise<EbayItemAspect[]> {
    const res = await this.rest.request<{ aspects?: RawAspect[] }>({ api: 'taxonomy', method: 'GET', path: `/category_tree/${encodeURIComponent(treeId)}/get_item_aspects_for_category`, query: { category_id: categoryId }, ctx });
    return (res.body?.aspects ?? []).map(mapAspect);
  }

  async getShippingServices(ctx: EbayCallContext): Promise<Array<{ code: string; description: string; domestic: boolean }>> {
    const res = await this.rest.request<{ shippingServices?: Array<{ shippingService?: string; description?: string; internationalService?: boolean; validForSellingFlow?: boolean }> }>({
      api: 'metadata',
      method: 'GET',
      path: `/shipping/marketplace/${encodeURIComponent(ctx.marketplaceId)}/get_shipping_services`,
      ctx,
    });
    return (res.body?.shippingServices ?? [])
      .filter((s) => s.shippingService && s.validForSellingFlow !== false)
      .map((s) => ({ code: s.shippingService!, description: s.description ?? s.shippingService!, domestic: s.internationalService !== true }));
  }
}
