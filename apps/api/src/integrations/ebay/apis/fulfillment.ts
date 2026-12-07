/**
 * Fulfillment API (sell/fulfillment/v1): orders and shipping fulfilments.
 * From docs/ebay/reference/sell_fulfillment_v1_oas3.json.
 */
import type { EbayCallContext, EbayOrder, EbayOrderSearch, EbayOrdersPage, EbayShippingFulfillment, EbayShippingFulfillmentInput } from '../ebay.types.js';
import { EbayMalformedReplyError } from '../errors.js';
import type { RestTransport } from '../rest-transport.js';

export class FulfillmentApi {
  constructor(private readonly rest: RestTransport) {}

  async getOrder(ctx: EbayCallContext, orderId: string): Promise<EbayOrder | null> {
    const res = await this.rest.request<EbayOrder>({ api: 'fulfillment', method: 'GET', path: `/order/${encodeURIComponent(orderId)}`, ctx, notFoundAsNull: true });
    return res.body;
  }

  async getOrders(ctx: EbayCallContext, search: EbayOrderSearch): Promise<EbayOrdersPage> {
    const res = await this.rest.request<EbayOrdersPage>({
      api: 'fulfillment',
      method: 'GET',
      path: '/order',
      query: {
        filter: search.modifiedSince ? `lastmodifieddate:[${search.modifiedSince}..]` : undefined,
        limit: search.limit ?? 50,
        offset: search.offset ?? 0,
      },
      ctx,
    });
    return { orders: res.body?.orders ?? [], total: res.body?.total, offset: res.body?.offset, limit: res.body?.limit, next: res.body?.next };
  }

  async createShippingFulfillment(ctx: EbayCallContext, orderId: string, input: EbayShippingFulfillmentInput): Promise<{ fulfillmentId: string }> {
    const res = await this.rest.request<{ fulfillmentId?: string }>({ api: 'fulfillment', method: 'POST', path: `/order/${encodeURIComponent(orderId)}/shipping_fulfillment`, body: input, ctx });
    // eBay answers 201 with the new fulfilment's address in Location; the id is its last segment.
    const location = res.headers.get('location') ?? '';
    const fulfillmentId = res.body?.fulfillmentId ?? location.split('/').filter(Boolean).pop();
    if (!fulfillmentId) throw new EbayMalformedReplyError('fulfillment', 'createShippingFulfillment returned no id');
    return { fulfillmentId };
  }

  async getShippingFulfillments(ctx: EbayCallContext, orderId: string): Promise<EbayShippingFulfillment[]> {
    const res = await this.rest.request<{ fulfillments?: EbayShippingFulfillment[] }>({ api: 'fulfillment', method: 'GET', path: `/order/${encodeURIComponent(orderId)}/shipping_fulfillment`, ctx });
    return res.body?.fulfillments ?? [];
  }
}
