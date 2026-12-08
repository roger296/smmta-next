/**
 * Notification set-up: one destination (our webhook address) and one
 * subscription per topic, created idempotently. Runs only from the
 * "Set up notifications" button, never by itself.
 *
 * MARKETPLACE_ACCOUNT_DELETION is configured on the keyset in eBay's developer
 * portal, not through this API, so it is not subscribed here (see HANDOVER.md).
 */
import { getEnv } from '../../config/env.js';
import { getEbay, EbayHttpError } from '../../integrations/ebay/index.js';
import { callContext, type EbayChannel } from './ebay-channels.js';
import { outboundMode } from './guard.js';
import { runLogged } from './sync-log.js';
import { getEbayTokens } from './token.service.js';

export const SUBSCRIBED_TOPICS = [
  'ORDER_CONFIRMATION',
  'ORDER_CANCELLATION_ACTIVITY',
  'ORDER_RETURN_ACTIVITY',
  'ORDER_INQUIRY_ACTIVITY',
  'AUTHORIZATION_REVOCATION',
] as const;

export class NotificationSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotificationSetupError';
  }
}

export interface SetupResult {
  destinationId: string;
  created: string[];
  existing: string[];
}

export async function setupNotifications(ch: EbayChannel): Promise<SetupResult> {
  outboundMode('notification', ch);
  const env = getEnv();
  const endpoint = env.EBAY_WEBHOOK_PUBLIC_URL.trim();
  if (!endpoint.startsWith('https://')) throw new NotificationSetupError('EBAY_WEBHOOK_PUBLIC_URL must be set to the public https:// address of /api/webhooks/ebay');
  if (env.EBAY_VERIFICATION_TOKEN.length < 32) throw new NotificationSetupError('EBAY_VERIFICATION_TOKEN must be set (32 to 80 characters, letters, digits, _ and -)');
  const ctx = callContext(ch);
  const ebay = getEbay(getEbayTokens()).orders;

  const destinations = await ebay.getDestinations(ctx);
  let destinationId = destinations.find((d) => d.deliveryConfig?.endpoint === endpoint)?.destinationId;
  if (!destinationId) {
    const create = (key: string) =>
      runLogged<{ destinationId: string }>(
        { channelId: ch.channel.id, accountId: ctx.accountId, api: 'notification', entityType: 'destination', entityId: endpoint, operation: 'createDestination', key, request: { endpoint } },
        () => ebay.createDestination(ctx, { name: 'SMMTA-NEXT', endpoint, verificationToken: env.EBAY_VERIFICATION_TOKEN }),
        {
          reconcile: async () => {
            const found = (await ebay.getDestinations(ctx)).find((d) => d.deliveryConfig?.endpoint === endpoint);
            return found ? { done: true, result: { destinationId: found.destinationId } } : { done: false };
          },
        },
      );
    const baseKey = `notification:destination:${ctx.accountId}:${endpoint}`;
    let out = await create(baseKey);
    // A stored success for a destination eBay no longer lists (deleted on eBay's side): make a new one.
    if (out.status === 'succeeded' && out.skipped) out = await create(`${baseKey}:${Date.now()}`);
    if (out.status !== 'succeeded') throw new NotificationSetupError('destination was not created');
    destinationId = out.result.destinationId;
  }

  const subs = await ebay.getSubscriptions(ctx);
  const created: string[] = [];
  const existing: string[] = [];
  for (const topicId of SUBSCRIBED_TOPICS) {
    if (subs.some((s) => s.topicId === topicId)) {
      existing.push(topicId);
      continue;
    }
    try {
      await runLogged(
        { channelId: ch.channel.id, accountId: ctx.accountId, api: 'notification', entityType: 'subscription', entityId: topicId, operation: 'createSubscription', key: `notification:subscription:${ctx.accountId}:${topicId}:${destinationId}`, request: { topicId, destinationId } },
        () => ebay.createSubscription(ctx, { topicId, destinationId: destinationId! }),
        {
          reconcile: async () => {
            const found = (await ebay.getSubscriptions(ctx)).find((s) => s.topicId === topicId);
            return found ? { done: true, result: { subscriptionId: found.subscriptionId } } : { done: false };
          },
        },
      );
      created.push(topicId);
    } catch (err) {
      // 409: eBay already has it (made elsewhere); count it as existing.
      if (err instanceof EbayHttpError && err.status === 409) existing.push(topicId);
      else throw err;
    }
  }
  return { destinationId, created, existing };
}
