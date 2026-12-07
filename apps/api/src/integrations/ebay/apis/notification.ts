/**
 * Notification API (commerce/notification/v1): public keys for signature
 * checks, destinations and subscriptions.
 * From docs/ebay/reference/commerce_notification_v1_oas3.json.
 */
import type { EbayCallContext, EbayDestination, EbayPublicKey, EbaySubscription } from '../ebay.types.js';
import { EbayMalformedReplyError } from '../errors.js';
import type { RestTransport } from '../rest-transport.js';

export class NotificationApi {
  constructor(private readonly rest: RestTransport) {}

  async getPublicKey(ctx: Pick<EbayCallContext, 'accountId'>, keyId: string): Promise<EbayPublicKey> {
    const res = await this.rest.request<EbayPublicKey>({ api: 'notification', method: 'GET', path: `/public_key/${encodeURIComponent(keyId)}`, ctx, appToken: true });
    if (!res.body?.key) throw new EbayMalformedReplyError('notification', 'getPublicKey returned no key');
    return res.body;
  }

  async getDestinations(ctx: EbayCallContext): Promise<EbayDestination[]> {
    const res = await this.rest.request<{ destinations?: EbayDestination[] }>({ api: 'notification', method: 'GET', path: '/destination', ctx, appToken: true });
    return res.body?.destinations ?? [];
  }

  async createDestination(ctx: EbayCallContext, input: { name: string; endpoint: string; verificationToken: string }): Promise<{ destinationId: string }> {
    const res = await this.rest.request<{ destinationId?: string }>({
      api: 'notification',
      method: 'POST',
      path: '/destination',
      body: { name: input.name, status: 'ENABLED', deliveryConfig: { endpoint: input.endpoint, verificationToken: input.verificationToken } },
      ctx,
      appToken: true,
    });
    const id = res.body?.destinationId ?? (res.headers.get('location') ?? '').split('/').filter(Boolean).pop();
    if (!id) throw new EbayMalformedReplyError('notification', 'createDestination returned no id');
    return { destinationId: id };
  }

  async getSubscriptions(ctx: EbayCallContext): Promise<EbaySubscription[]> {
    const res = await this.rest.request<{ subscriptions?: EbaySubscription[] }>({ api: 'notification', method: 'GET', path: '/subscription', ctx });
    return res.body?.subscriptions ?? [];
  }

  async createSubscription(ctx: EbayCallContext, input: { topicId: string; destinationId: string }): Promise<{ subscriptionId: string }> {
    const res = await this.rest.request<{ subscriptionId?: string }>({
      api: 'notification',
      method: 'POST',
      path: '/subscription',
      body: { topicId: input.topicId, destinationId: input.destinationId, status: 'ENABLED', payload: { format: 'JSON', schemaVersion: '1.0', deliveryProtocol: 'HTTPS' } },
      ctx,
    });
    const id = res.body?.subscriptionId ?? (res.headers.get('location') ?? '').split('/').filter(Boolean).pop();
    if (!id) throw new EbayMalformedReplyError('notification', 'createSubscription returned no id');
    return { subscriptionId: id };
  }
}
