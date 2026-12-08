/**
 * Inventory API (sell/inventory/v1): inventory items, item groups, offers,
 * publication, bulk price and quantity, and inventory locations.
 * Paths and bodies from docs/ebay/reference/sell_inventory_v1_oas3.json.
 */
import type {
  EbayCallContext,
  EbayInventoryItem,
  EbayInventoryItemGroup,
  EbayInventoryItemWithSku,
  EbayInventoryItemsPage,
  EbayInventoryLocation,
  EbayOffer,
  EbayOfferInput,
  EbayPriceQuantityRequest,
  EbayPriceQuantityResponse,
} from '../ebay.types.js';
import { EbayHttpError, EbayMalformedReplyError } from '../errors.js';
import type { RestTransport } from '../rest-transport.js';

const enc = encodeURIComponent;

export class InventoryApi {
  constructor(private readonly rest: RestTransport) {}

  async createOrReplaceInventoryItem(ctx: EbayCallContext, sku: string, item: EbayInventoryItem): Promise<void> {
    await this.rest.request({ api: 'inventory', method: 'PUT', path: `/inventory_item/${enc(sku)}`, body: item, ctx });
  }

  async getInventoryItem(ctx: EbayCallContext, sku: string): Promise<EbayInventoryItemWithSku | null> {
    const res = await this.rest.request<EbayInventoryItemWithSku>({ api: 'inventory', method: 'GET', path: `/inventory_item/${enc(sku)}`, ctx, notFoundAsNull: true });
    return res.body;
  }

  async getInventoryItems(ctx: EbayCallContext, page: { limit: number; offset: number }): Promise<EbayInventoryItemsPage> {
    const res = await this.rest.request<EbayInventoryItemsPage>({ api: 'inventory', method: 'GET', path: '/inventory_item', query: { limit: page.limit, offset: page.offset }, ctx });
    return res.body ?? { inventoryItems: [], total: 0 };
  }

  async createOrReplaceInventoryItemGroup(ctx: EbayCallContext, key: string, group: EbayInventoryItemGroup): Promise<void> {
    await this.rest.request({ api: 'inventory', method: 'PUT', path: `/inventory_item_group/${enc(key)}`, body: group, ctx });
  }

  async getInventoryItemGroup(ctx: EbayCallContext, key: string): Promise<EbayInventoryItemGroup | null> {
    const res = await this.rest.request<EbayInventoryItemGroup>({ api: 'inventory', method: 'GET', path: `/inventory_item_group/${enc(key)}`, ctx, notFoundAsNull: true });
    return res.body;
  }

  async deleteInventoryItemGroup(ctx: EbayCallContext, key: string): Promise<void> {
    await this.rest.request({ api: 'inventory', method: 'DELETE', path: `/inventory_item_group/${enc(key)}`, ctx, notFoundAsNull: true });
  }

  async createOffer(ctx: EbayCallContext, offer: EbayOfferInput): Promise<{ offerId: string }> {
    const res = await this.rest.request<{ offerId?: string }>({ api: 'inventory', method: 'POST', path: '/offer', body: offer, ctx });
    if (!res.body?.offerId) throw new EbayMalformedReplyError('inventory', 'createOffer returned no offerId');
    return { offerId: res.body.offerId };
  }

  async updateOffer(ctx: EbayCallContext, offerId: string, offer: EbayOfferInput): Promise<void> {
    // updateOffer takes EbayOfferDetailsWithId: the SKU, marketplace and format are fixed at creation.
    const { sku: _sku, marketplaceId: _m, format: _f, ...rest } = offer;
    await this.rest.request({ api: 'inventory', method: 'PUT', path: `/offer/${enc(offerId)}`, body: rest, ctx });
  }

  async getOffers(ctx: EbayCallContext, sku: string): Promise<EbayOffer[]> {
    try {
      const res = await this.rest.request<{ offers?: EbayOffer[] }>({
        api: 'inventory',
        method: 'GET',
        path: '/offer',
        query: { sku, marketplace_id: ctx.marketplaceId, limit: 25 },
        ctx,
        notFoundAsNull: true,
      });
      return res.body?.offers ?? [];
    } catch (err) {
      // eBay answers 400 with errorId 25713 when the SKU has no offers. // UNVERIFIED id
      if (err instanceof EbayHttpError && err.status === 400 && err.errorIds.includes(25713)) return [];
      throw err;
    }
  }

  async deleteOffer(ctx: EbayCallContext, offerId: string): Promise<void> {
    await this.rest.request({ api: 'inventory', method: 'DELETE', path: `/offer/${enc(offerId)}`, ctx, notFoundAsNull: true });
  }

  async publishOffer(ctx: EbayCallContext, offerId: string): Promise<{ listingId: string }> {
    const res = await this.rest.request<{ listingId?: string }>({ api: 'inventory', method: 'POST', path: `/offer/${enc(offerId)}/publish`, ctx });
    if (!res.body?.listingId) throw new EbayMalformedReplyError('inventory', 'publishOffer returned no listingId');
    return { listingId: res.body.listingId };
  }

  async publishOfferByInventoryItemGroup(ctx: EbayCallContext, key: string): Promise<{ listingId: string }> {
    const res = await this.rest.request<{ listingId?: string }>({
      api: 'inventory',
      method: 'POST',
      path: '/offer/publish_by_inventory_item_group',
      body: { inventoryItemGroupKey: key, marketplaceId: ctx.marketplaceId },
      ctx,
    });
    if (!res.body?.listingId) throw new EbayMalformedReplyError('inventory', 'publishOfferByInventoryItemGroup returned no listingId');
    return { listingId: res.body.listingId };
  }

  async withdrawOffer(ctx: EbayCallContext, offerId: string): Promise<{ listingId?: string }> {
    // Withdrawing is repeatable: a second withdraw of an ended offer has the same effect.
    const res = await this.rest.request<{ listingId?: string }>({ api: 'inventory', method: 'POST', path: `/offer/${enc(offerId)}/withdraw`, ctx, repeatable: true });
    return { listingId: res.body?.listingId };
  }

  async withdrawOfferByInventoryItemGroup(ctx: EbayCallContext, key: string): Promise<void> {
    await this.rest.request({
      api: 'inventory',
      method: 'POST',
      path: '/offer/withdraw_by_inventory_item_group',
      body: { inventoryItemGroupKey: key, marketplaceId: ctx.marketplaceId },
      ctx,
      repeatable: true,
    });
  }

  async bulkUpdatePriceQuantity(ctx: EbayCallContext, requests: EbayPriceQuantityRequest[]): Promise<EbayPriceQuantityResponse[]> {
    // Setting absolute values is repeatable: sending the same quantity twice leaves the same quantity.
    const res = await this.rest.request<{ responses?: EbayPriceQuantityResponse[] }>({
      api: 'inventory',
      method: 'POST',
      path: '/bulk_update_price_quantity',
      body: { requests },
      ctx,
      repeatable: true,
    });
    return res.body?.responses ?? [];
  }

  async createOrReplaceInventoryLocation(ctx: EbayCallContext, key: string, location: EbayInventoryLocation): Promise<void> {
    // createInventoryLocation is POST /location/{key}; it refuses an existing key, so read first.
    const existing = await this.getInventoryLocation(ctx, key);
    if (existing) {
      await this.rest.request({ api: 'inventory', method: 'POST', path: `/location/${enc(key)}/update_location_details`, body: { name: location.name, location: location.location, locationTypes: location.locationTypes }, ctx, repeatable: true });
      return;
    }
    await this.rest.request({ api: 'inventory', method: 'POST', path: `/location/${enc(key)}`, body: location, ctx });
  }

  async getInventoryLocation(ctx: EbayCallContext, key: string): Promise<EbayInventoryLocation | null> {
    const res = await this.rest.request<EbayInventoryLocation>({ api: 'inventory', method: 'GET', path: `/location/${enc(key)}`, ctx, notFoundAsNull: true });
    return res.body;
  }
}
