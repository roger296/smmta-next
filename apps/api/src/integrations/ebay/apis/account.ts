/**
 * Account API v1 (sell/account/v1): postage (fulfilment) policies, and the
 * seller's payment and returns policies, which this integration only reads.
 * Paths and bodies from docs/ebay/reference/sell_account_v1_oas3.json.
 */
import type { EbayCallContext, EbayFulfillmentPolicy, EbayFulfillmentPolicyInput, EbayPolicySummary } from '../ebay.types.js';
import { EbayMalformedReplyError } from '../errors.js';
import type { RestTransport } from '../rest-transport.js';

export class AccountApi {
  constructor(private readonly rest: RestTransport) {}

  async createFulfillmentPolicy(ctx: EbayCallContext, policy: EbayFulfillmentPolicyInput): Promise<{ fulfillmentPolicyId: string }> {
    const res = await this.rest.request<{ fulfillmentPolicyId?: string }>({ api: 'account', method: 'POST', path: '/fulfillment_policy/', body: policy, ctx });
    if (!res.body?.fulfillmentPolicyId) throw new EbayMalformedReplyError('account', 'createFulfillmentPolicy returned no id');
    return { fulfillmentPolicyId: res.body.fulfillmentPolicyId };
  }

  async updateFulfillmentPolicy(ctx: EbayCallContext, id: string, policy: EbayFulfillmentPolicyInput): Promise<void> {
    await this.rest.request({ api: 'account', method: 'PUT', path: `/fulfillment_policy/${encodeURIComponent(id)}`, body: policy, ctx });
  }

  async getFulfillmentPolicies(ctx: EbayCallContext): Promise<EbayFulfillmentPolicy[]> {
    const res = await this.rest.request<{ fulfillmentPolicies?: EbayFulfillmentPolicy[] }>({ api: 'account', method: 'GET', path: '/fulfillment_policy', query: { marketplace_id: ctx.marketplaceId }, ctx });
    return res.body?.fulfillmentPolicies ?? [];
  }

  async getPaymentPolicies(ctx: EbayCallContext): Promise<EbayPolicySummary[]> {
    const res = await this.rest.request<{ paymentPolicies?: Array<{ paymentPolicyId: string; name: string; marketplaceId?: string }> }>({ api: 'account', method: 'GET', path: '/payment_policy', query: { marketplace_id: ctx.marketplaceId }, ctx });
    return (res.body?.paymentPolicies ?? []).map((p) => ({ id: p.paymentPolicyId, name: p.name, marketplaceId: p.marketplaceId }));
  }

  async getReturnPolicies(ctx: EbayCallContext): Promise<EbayPolicySummary[]> {
    const res = await this.rest.request<{ returnPolicies?: Array<{ returnPolicyId: string; name: string; marketplaceId?: string }> }>({ api: 'account', method: 'GET', path: '/return_policy', query: { marketplace_id: ctx.marketplaceId }, ctx });
    return (res.body?.returnPolicies ?? []).map((p) => ({ id: p.returnPolicyId, name: p.name, marketplaceId: p.marketplaceId }));
  }
}
