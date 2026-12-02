/**
 * POST /api/v1/storefront/events — a storefront forwards the browser's Store
 * Analytics events (docs/ANALYTICS.md). Storefront API key; the shop comes
 * from the key's channel. Always 202 for a valid body, bots included, so a
 * caller learns nothing from the answer.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { WEB_EVENT_KINDS } from '../../db/schema/index.js';
import { apiKeyAuth, getApiKeyContext } from '../../shared/middleware/api-key.js';
import { CollectService } from './collect.service.js';

const text = (n: number) => z.string().max(n).nullish();
const eventSchema = z.object({
  kind: z.enum(WEB_EVENT_KINDS),
  path: z.string().min(1).max(2048),
  productId: text(64),
  groupId: text(64),
  orderId: text(64),
  referrer: text(2048),
  utmSource: text(500),
  utmMedium: text(500),
  utmCampaign: text(500),
  eid: text(64),
});
const bodySchema = z.object({
  ip: z.string().min(1).max(64),
  userAgent: z.string().max(1024).default(''),
  events: z.array(eventSchema).min(1).max(20),
});

const service = new CollectService();

export async function analyticsCollectRoutes(app: FastifyInstance) {
  app.addHook('preHandler', apiKeyAuth(['storefront:write']));
  app.post('/storefront/events', { schema: { tags: ['storefront'], summary: 'Record Store Analytics events' } }, async (request, reply) => {
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ success: false, error: 'Invalid request body', issues: parsed.error.issues });
    const ctx = getApiKeyContext(request);
    const kept = await service.record({ companyId: ctx.companyId, channelId: ctx.channelId ?? null, ...parsed.data });
    return reply.status(202).send({ success: true, data: { kept } });
  });
}
