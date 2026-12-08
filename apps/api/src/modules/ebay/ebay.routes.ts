/**
 * Admin routes for the eBay integration, under /api/v1/ebay (JWT). Every one
 * is reachable by the Claude connector through admin_get / admin_request.
 *
 *   GET  /ebay/status                       connection, switches, calls today
 *   POST /ebay/channels/:id/connect         start eBay's consent page
 *   POST /ebay/channels/:id/pause           Pause: stop every outbound change
 *   POST /ebay/channels/:id/resume
 *   PATCH /ebay/channels/:id/settings       channel settings (caps, buffers, policies…)
 *   GET  /ebay/usage                        today's calls per API
 *   POST /ebay/channels/:id/notifications/setup   destination + subscriptions (button only)
 *   GET  /ebay/notifications                the webhook inbox (topic, status filters)
 *   POST /ebay/notifications/:id/replay     process one inbox row again
 *
 * The consent callback (GET /api/ebay/oauth/callback) is public (the browser arrives from eBay without our
 * token); it is in ebayPublicRoutes and protected by the signed single-use state.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getEnv } from '../../config/env.js';
import { getAuthUser, requireAuth } from '../../shared/middleware/auth.js';
import { ebayChannelSettingsPatchSchema } from './channel-settings.js';
import { completeConsent, callCountsToday, connectionStatus, EbayConsentError, startConsent } from './connection.service.js';
import { EbayChannelNotFoundError, EbayNotConnectedError, loadEbayChannel, patchChannelSettings, setPaused } from './ebay-channels.js';
import { EbayOutboundRefusedError } from './guard.js';
import { listNotifications, replayNotification } from './inbox.js';
import { NotificationSetupError, setupNotifications } from './subscriptions.js';

const idParams = z.object({ id: z.string().uuid() });

export async function ebayRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof EbayChannelNotFoundError) return reply.status(404).send({ success: false, error: err.message });
    if (err instanceof EbayOutboundRefusedError || err instanceof NotificationSetupError || err instanceof EbayNotConnectedError) {
      return reply.status(409).send({ success: false, error: err.message });
    }
    if (err instanceof z.ZodError) return reply.status(400).send({ success: false, error: 'Invalid request', details: err.flatten() });
    throw err;
  });

  app.get('/ebay/status', async () => ({ success: true, data: await connectionStatus() }));

  app.get('/ebay/usage', async () => ({ success: true, data: await callCountsToday() }));

  app.post('/ebay/channels/:id/connect', async (request) => {
    const { id } = idParams.parse(request.params);
    const user = getAuthUser(request);
    const { url } = await startConsent(id, user.email ?? user.userId);
    return { success: true, data: { url } };
  });

  app.post('/ebay/channels/:id/pause', async (request) => {
    const { id } = idParams.parse(request.params);
    await loadEbayChannel(id);
    const user = getAuthUser(request);
    await setPaused(id, true, user.email ?? user.userId);
    return { success: true, data: { paused: true } };
  });

  app.post('/ebay/channels/:id/resume', async (request) => {
    const { id } = idParams.parse(request.params);
    await loadEbayChannel(id);
    await setPaused(id, false);
    return { success: true, data: { paused: false } };
  });

  app.post('/ebay/channels/:id/notifications/setup', async (request) => {
    const { id } = idParams.parse(request.params);
    const data = await setupNotifications(await loadEbayChannel(id));
    return { success: true, data };
  });

  app.get('/ebay/notifications', async (request) => {
    const q = z.object({ topic: z.string().optional(), status: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).parse(request.query ?? {});
    const rows = await listNotifications(q);
    return {
      success: true,
      data: rows.map((r) => ({ id: r.id, notificationId: r.notificationId, topic: r.topic, status: r.status, attempts: r.attempts, error: r.error, receivedAt: r.receivedAt, processedAt: r.processedAt })),
    };
  });

  app.post('/ebay/notifications/:id/replay', async (request) => {
    const { id } = idParams.parse(request.params);
    const { force } = z.object({ force: z.boolean().optional() }).parse(request.body ?? {});
    const outcome = await replayNotification(id, { force });
    return { success: true, data: { outcome } };
  });

  app.patch('/ebay/channels/:id/settings', async (request) => {
    const { id } = idParams.parse(request.params);
    const patch = ebayChannelSettingsPatchSchema.parse(request.body ?? {});
    await loadEbayChannel(id);
    await patchChannelSettings(id, patch);
    return { success: true, data: (await loadEbayChannel(id)).settings };
  });
}

/** Public: eBay's consent page sends the browser here. */
export async function ebayPublicRoutes(app: FastifyInstance): Promise<void> {
  app.get('/ebay/oauth/callback', async (request, reply) => {
    const q = z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional(), error_description: z.string().optional() }).parse(request.query ?? {});
    const back = (params: Record<string, string>) => `${getEnv().ADMIN_BASE_URL}/integrations/ebay?${new URLSearchParams(params).toString()}`;
    if (q.error || !q.code || !q.state) {
      return reply.redirect(back({ error: q.error_description ?? q.error ?? 'eBay did not complete the sign-in' }), 302);
    }
    try {
      await completeConsent(q.code, q.state);
      return reply.redirect(back({ connected: '1' }), 302);
    } catch (err) {
      request.log.warn({ err: (err as Error).message }, 'eBay consent callback refused');
      const message = err instanceof EbayConsentError ? err.message : 'eBay sign-in could not be completed. Try again.';
      return reply.redirect(back({ error: message }), 302);
    }
  });
}
