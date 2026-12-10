/**
 * Store Analytics: recording what a storefront reports (docs/ANALYTICS.md).
 *
 * The storefront forwards the browser's events with the visitor's IP address
 * and browser string. Neither is stored: they are hashed with today's salt
 * into the daily visitor id, and the salt is deleted after two days.
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gte, inArray, lt, ne } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { emailSends, webEvents, webSalts, type WebEventKind, type WebSource } from '../../db/schema/index.js';
import { bringsSource, cleanPath, clip, deviceOf, isBot, referrerHost, sourceOf, uuidOrNull } from './classify.js';

export interface IncomingEvent {
  kind: WebEventKind;
  path: string;
  productId?: string | null;
  groupId?: string | null;
  orderId?: string | null;
  referrer?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  eid?: string | null;
}

export interface CollectInput {
  companyId: string;
  channelId: string | null;
  ip: string;
  userAgent: string;
  events: IncomingEvent[];
  now?: Date;
}

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const salts = new Map<string, string>();

/** Today's salt, made on first use. Every API process gets the same one. */
export async function saltFor(day: string): Promise<string> {
  const cached = salts.get(day);
  if (cached) return cached;
  const db = getDb();
  await db.insert(webSalts).values({ day, salt: randomBytes(32).toString('hex') }).onConflictDoNothing();
  const [row] = await db.select().from(webSalts).where(eq(webSalts.day, day));
  salts.clear(); // only today's (and at midnight, the new day's) is ever needed
  salts.set(day, row!.salt);
  return row!.salt;
}

export function visitorHash(salt: string, ip: string, userAgent: string, channelId: string | null): string {
  return createHash('sha256').update(`${salt}|${ip}|${userAgent}|${channelId ?? ''}`).digest('hex').slice(0, 32);
}

/** Delete salts older than yesterday, so old visitor ids can't be re-made. Returns how many went. */
export async function dropOldSalts(now = new Date()): Promise<number> {
  const yesterday = dayOf(new Date(now.getTime() - 86_400_000));
  salts.clear();
  const gone = await getDb().delete(webSalts).where(lt(webSalts.day, yesterday)).returning({ day: webSalts.day });
  return gone.length;
}

type Carried = Pick<typeof webEvents.$inferInsert, 'source' | 'referrerHost' | 'utmSource' | 'utmMedium' | 'utmCampaign' | 'emailSendId' | 'emailCampaignId'>;

export class CollectService {
  /** Record a batch; returns how many events were kept (0 for a bot). */
  async record(input: CollectInput): Promise<number> {
    if (isBot(input.userAgent) || input.events.length === 0) return 0;
    const now = input.now ?? new Date();
    const db = getDb();
    const visitor = visitorHash(await saltFor(dayOf(now)), input.ip, input.userAgent, input.channelId);
    const device = deviceOf(input.userAgent);

    // The visit's source so far today: the latest event that brought one.
    const [last] = await db
      .select()
      .from(webEvents)
      .where(and(eq(webEvents.visitor, visitor), gte(webEvents.occurredAt, new Date(now.getTime() - 86_400_000))))
      .orderBy(desc(webEvents.occurredAt), desc(webEvents.id))
      .limit(1);
    let carried: Carried = last
      ? {
          source: last.source,
          referrerHost: last.referrerHost,
          utmSource: last.utmSource,
          utmMedium: last.utmMedium,
          utmCampaign: last.utmCampaign,
          emailSendId: last.emailSendId,
          emailCampaignId: last.emailCampaignId,
        }
      : { source: 'direct' satisfies WebSource };

    // Email sends named by the links, to credit the campaign.
    const eids = [...new Set(input.events.map((e) => uuidOrNull(e.eid)).filter((x): x is string => !!x))];
    const campaignOf = new Map<string, string | null>();
    if (eids.length) {
      for (const s of await db.select({ id: emailSends.id, campaignId: emailSends.campaignId }).from(emailSends).where(and(inArray(emailSends.id, eids), ne(emailSends.kind, 'test')))) {
        campaignOf.set(s.id, s.campaignId);
      }
    }

    const rows: Array<typeof webEvents.$inferInsert> = [];
    input.events.forEach((e, i) => {
      const eid = uuidOrNull(e.eid);
      const arrival = { referrer: e.referrer, utmSource: e.utmSource, utmMedium: e.utmMedium, utmCampaign: e.utmCampaign, eid };
      if (bringsSource(arrival, e.path)) {
        const known = eid && campaignOf.has(eid);
        carried = {
          source: sourceOf(arrival),
          referrerHost: referrerHost(e.referrer),
          utmSource: clip(e.utmSource),
          utmMedium: clip(e.utmMedium),
          utmCampaign: clip(e.utmCampaign),
          emailSendId: known ? eid : null,
          emailCampaignId: known ? (campaignOf.get(eid!) ?? null) : null,
        };
      }
      rows.push({
        companyId: input.companyId,
        channelId: input.channelId,
        // Keep the batch's order: a page view comes before the product view it holds.
        occurredAt: new Date(now.getTime() + i),
        kind: e.kind,
        visitor,
        path: cleanPath(e.path),
        productId: uuidOrNull(e.productId),
        groupId: uuidOrNull(e.groupId),
        orderId: uuidOrNull(e.orderId),
        device,
        ...carried,
      });
    });
    await db.insert(webEvents).values(rows);
    return rows.length;
  }
}
