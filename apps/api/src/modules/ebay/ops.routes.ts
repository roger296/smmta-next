/**
 * Admin routes for running the eBay integration (JWT), under /api/v1/ebay.
 *
 *   GET  /ebay/alerts?includeResolved=true&kind=   alert records, sent state, counts
 *   POST /ebay/alerts/:id/resolve                  mark an alert dealt with
 *   GET  /ebay/activity?listingId&orderId&operation&status&q&page&pageSize   the sync log
 *   GET  /ebay/activity/operations                 operation names for the filter
 *   GET  /ebay/summary                             one-call status: channels, switches, listing counts, alerts, order errors (admin_ebay_status)
 *
 * Replaying a notification is POST /ebay/notifications/:id/replay (ebay.routes.ts).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../../shared/middleware/auth.js';
import { activityOperations, ebaySummary, listActivity, listAlerts, resolveAlertById } from './activity.service.js';

export async function ebayOpsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) return reply.status(400).send({ success: false, error: 'Invalid request', details: err.flatten() });
    throw err;
  });

  app.get('/ebay/alerts', async (req) => {
    const q = z.object({ includeResolved: z.enum(['true', 'false']).optional(), kind: z.string().max(60).optional() }).parse(req.query ?? {});
    return { success: true, data: await listAlerts({ includeResolved: q.includeResolved === 'true', kind: q.kind }) };
  });

  app.post('/ebay/alerts/:id/resolve', async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    if (!(await resolveAlertById(id))) return reply.status(404).send({ success: false, error: 'Not found or already resolved' });
    return { success: true, data: { resolved: true } };
  });

  app.get('/ebay/activity', async (req) => {
    const q = z
      .object({
        channelId: z.string().uuid().optional(),
        listingId: z.string().uuid().optional(),
        orderId: z.string().uuid().optional(),
        operation: z.string().max(80).optional(),
        status: z.enum(['succeeded', 'failed', 'ambiguous', 'in_progress', 'dry_run', 'problems']).optional(),
        q: z.string().max(200).optional(),
        page: z.coerce.number().int().min(1).optional(),
        pageSize: z.coerce.number().int().min(1).max(200).optional(),
      })
      .parse(req.query ?? {});
    const res = await listActivity(q);
    return { success: true, data: res.rows, total: res.total, page: res.page, pageSize: res.pageSize };
  });

  app.get('/ebay/summary', async () => ({ success: true, data: await ebaySummary() }));

  app.get('/ebay/activity/operations', async () => ({ success: true, data: await activityOperations() }));
}
