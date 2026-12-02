/**
 * Store Analytics admin routes (docs/ANALYTICS.md), under /api/v1/analytics.
 * Signed-in admin users; also reachable by the Claude connector.
 *
 * Every report takes `from` and `to` (UK dates, YYYY-MM-DD; default the last
 * 30 days) or `days`, and `channel` (a shop's sales channel id; default every
 * shop).
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../config/database.js';
import { channels } from '../../db/schema/index.js';
import { requireAuth } from '../../shared/middleware/auth.js';
import { AnalyticsReportsService, lastDays, type Range } from './reports.service.js';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date like 2026-12-01');
const rangeQuery = z.object({
  from: day.optional(),
  to: day.optional(),
  days: z.coerce.number().int().min(1).max(400).optional(),
  channel: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export class RangeError400 extends Error {}
class NotFound extends Error {}

export function parseRange(q: unknown, now = new Date()): Range & { limit?: number } {
  const p = rangeQuery.parse(q ?? {});
  const fallback = lastDays(p.days ?? 30, now);
  const from = p.from ?? fallback.from;
  const to = p.to ?? fallback.to;
  if (from > to) throw new RangeError400('from is after to');
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 400) throw new RangeError400('at most 400 days at a time');
  return { from, to, channelId: p.channel ?? null, limit: p.limit };
}

async function handled(reply: FastifyReply, fn: () => Promise<unknown>) {
  try {
    return { success: true as const, data: await fn() };
  } catch (err) {
    if (err instanceof z.ZodError) return reply.status(400).send({ success: false, error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (err instanceof RangeError400) return reply.status(400).send({ success: false, error: err.message });
    if (err instanceof NotFound) return reply.status(404).send({ success: false, error: err.message });
    throw err;
  }
}

export async function analyticsAdminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth);
  const reports = new AnalyticsReportsService();

  /** The shops to filter by. */
  app.get('/analytics/shops', async () => ({
    success: true,
    data: await getDb()
      .select({ id: channels.id, slug: channels.slug, name: channels.displayName })
      .from(channels)
      .where(eq(channels.kind, 'STOREFRONT'))
      .orderBy(asc(channels.displayName)),
  }));

  app.get('/analytics/overview', (req, reply) => handled(reply, () => reports.overview(parseRange(req.query))));
  /** Overview and sources together (the Claude connector's one-call summary). */
  app.get('/analytics/summary', (req, reply) =>
    handled(reply, async () => {
      const r = parseRange(req.query);
      const [overview, sources] = await Promise.all([reports.overview(r), reports.sources(r)]);
      return { ...overview, sources };
    }),
  );
  app.get('/analytics/pages', (req, reply) =>
    handled(reply, () => {
      const r = parseRange(req.query);
      return reports.pages(r, r.limit);
    }),
  );
  app.get('/analytics/products', (req, reply) =>
    handled(reply, () => {
      const r = parseRange(req.query);
      return reports.products(r, { limit: r.limit });
    }),
  );
  app.get('/analytics/sources', (req, reply) => handled(reply, () => reports.sources(parseRange(req.query))));
  app.get('/analytics/campaigns/:id', (req, reply) =>
    handled(reply, async () => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const report = await reports.campaign(id);
      if (!report) throw new NotFound('No such campaign');
      return report;
    }),
  );
}
