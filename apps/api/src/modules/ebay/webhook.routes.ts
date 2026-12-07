/**
 * The public eBay webhook (docs/ebay/SPEC.md § Notifications), at
 * /api/webhooks/ebay and /api/v1/webhooks/ebay like the other webhooks. No
 * sign-in: eBay's signature is the proof.
 *
 *  GET  ?challenge_code=…  → {"challengeResponse": sha256(code + token + endpoint)}
 *  POST                    → verify X-EBAY-SIGNATURE against the raw body.
 *                            Invalid: 412, nothing stored. Valid: one inbox row
 *                            (keyed by eBay's notification id) and a queued
 *                            job, 200. A duplicate: 200, nothing queued.
 * No other work happens inside the request.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { getEnv } from '../../config/env.js';
import { MalformedNotificationError, storeNotification, type EbayNotificationEnvelope } from './inbox.js';
import { challengeResponse, verifyNotification } from './notification-signature.js';

/** The address eBay calls: the configured one, else as this request arrived. */
export function endpointFor(request: FastifyRequest): string {
  const configured = getEnv().EBAY_WEBHOOK_PUBLIC_URL.trim();
  if (configured) return configured;
  const proto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ?? request.protocol;
  const host = (request.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() ?? request.headers.host;
  return `${proto}://${host}${request.url.split('?')[0]}`;
}

export async function ebayWebhookRoutes(app: FastifyInstance): Promise<void> {
  // Keep the body exactly as eBay sent it: the signature covers those bytes.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.get('/webhooks/ebay', async (request, reply) => {
    const code = (request.query as { challenge_code?: string })?.challenge_code;
    const token = getEnv().EBAY_VERIFICATION_TOKEN;
    if (!code || !token) return reply.status(400).send({ error: 'challenge_code and a configured verification token are required' });
    return reply.status(200).header('content-type', 'application/json').send({ challengeResponse: challengeResponse(code, token, endpointFor(request)) });
  });

  app.post('/webhooks/ebay', async (request, reply) => {
    const raw = typeof request.body === 'string' ? request.body : '';
    const check = await verifyNotification(raw, request.headers['x-ebay-signature'] as string | undefined);
    if (!check.ok) {
      request.log.warn({ reason: check.reason }, 'eBay notification refused');
      return reply.status(412).send();
    }
    let envelope: EbayNotificationEnvelope;
    try {
      envelope = JSON.parse(raw) as EbayNotificationEnvelope;
    } catch {
      return reply.status(400).send();
    }
    try {
      await storeNotification(envelope);
    } catch (err) {
      if (err instanceof MalformedNotificationError) return reply.status(400).send();
      throw err;
    }
    return reply.status(200).send();
  });
}
