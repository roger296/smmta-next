/**
 * POST /api/collect — Store Analytics events from the browser
 * (lib/site-stats.ts), forwarded to SMMTA-NEXT with the visitor's address and
 * browser, which the API hashes and never stores. Always 204: the page never
 * waits on, or learns anything from, the answer.
 */
import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { clientIp } from '@/lib/client-ip';
import { getEnv } from '@/lib/env';
import { postSiteEvents } from '@/lib/smmta';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const text = (n: number) => z.string().max(n).optional();
const bodySchema = z.object({
  events: z
    .array(
      z.object({
        kind: z.enum(['page_view', 'product_view', 'add_to_cart', 'purchase']),
        path: z.string().min(1).max(2048),
        productId: text(64),
        groupId: text(64),
        orderId: text(64),
        referrer: text(2048),
        utmSource: text(500),
        utmMedium: text(500),
        utmCampaign: text(500),
        eid: text(64),
      }),
    )
    .min(1)
    .max(20),
});

const none = () => new Response(null, { status: 204 });

export async function POST(request: NextRequest) {
  if (getEnv().STORE_SITE_STATS_DISABLED === 'true') return none();
  const raw = await request.text().catch(() => '');
  if (raw.length > 32_000) return none();
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return none();
  }
  const parsed = bodySchema.safeParse(json);
  const ip = clientIp(request.headers);
  if (!parsed.success || !ip) return none();
  try {
    await postSiteEvents({ ip, userAgent: request.headers.get('user-agent') ?? '', events: parsed.data.events });
  } catch {
    /* counting must never break the shop */
  }
  return none();
}
