/**
 * Store Analytics collection: the route a storefront calls, the daily visitor
 * id, carrying a visit's source, crediting email campaigns, and the salt.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { apiKeys, channels, emailCampaigns, emailSends, webEvents, webSalts } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { CampaignsService } from '../email/services/campaigns.service.js';
import { makeApiKey, makeContact } from '../email/testing.js';
import { CollectService, dropOldSalts, saltFor, visitorHash } from './collect.service.js';

const RUN = randomUUID().slice(0, 8);
const UA = `Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1 run-${RUN}`;
const COMPANY = getSingletonCompanyId();
const service = new CollectService();
let app: FastifyInstance;
let channelId: string;
let key: { raw: string; remove: () => Promise<void> };
const made = { campaigns: [] as string[], sends: [] as string[] };

const events = () => getDb().select().from(webEvents).where(eq(webEvents.channelId, channelId)).orderBy(asc(webEvents.occurredAt), asc(webEvents.id));

beforeAll(async () => {
  const [ch] = await getDb().insert(channels).values({ slug: `stats-${RUN}`, kind: 'STOREFRONT', displayName: 'Stats test' }).returning();
  channelId = ch!.id;
  key = await makeApiKey(['storefront:write']);
  await getDb().update(apiKeys).set({ channelId }).where(eq(apiKeys.prefix, key.raw.split('_')[1]!));
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  const db = getDb();
  await db.delete(webEvents).where(eq(webEvents.channelId, channelId));
  if (made.sends.length) await db.delete(emailSends).where(inArray(emailSends.id, made.sends));
  if (made.campaigns.length) await db.delete(emailCampaigns).where(inArray(emailCampaigns.id, made.campaigns));
  await key.remove();
  await db.delete(channels).where(eq(channels.id, channelId));
  await app.close();
});

async function emailSend() {
  const contact = await makeContact();
  const c = await new CampaignsService().create({ name: `Stats ${RUN}`, kind: 'manual', subject: 'S', segment: {} }, 'user-1');
  made.campaigns.push(c.id);
  const [s] = await getDb()
    .insert(emailSends)
    .values({ companyId: COMPANY, campaignId: c.id, contactId: contact.id, class: 'marketing', kind: 'manual', templateKey: 'manual', idempotencyKey: `stats:${randomUUID()}`, status: 'sent' })
    .returning();
  made.sends.push(s!.id);
  return { campaignId: c.id, sendId: s!.id };
}

describe('POST /storefront/events', () => {
  it('records a visit for the key’s shop, without the address or browser', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/storefront/events',
      headers: { authorization: `Bearer ${key.raw}` },
      payload: { ip: '203.0.113.7', userAgent: UA, events: [{ kind: 'page_view', path: '/shop?x=1', referrer: 'https://www.google.co.uk/' }] },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().data.kept).toBe(1);
    const [e] = await events();
    expect(e).toMatchObject({ channelId, kind: 'page_view', path: '/shop', source: 'search', referrerHost: 'google.co.uk', device: 'mobile' });
    expect(e!.visitor).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(e)).not.toContain('203.0.113.7');
  });

  it('refuses no key, a bad body, and counts no bots', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/v1/storefront/events', payload: { ip: '1.1.1.1', events: [] } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/v1/storefront/events', headers: { authorization: `Bearer ${key.raw}` }, payload: { ip: '1.1.1.1', events: [{ kind: 'hack', path: '/' }] } })).statusCode).toBe(400);
    const bot = await app.inject({ method: 'POST', url: '/api/v1/storefront/events', headers: { authorization: `Bearer ${key.raw}` }, payload: { ip: '1.1.1.1', userAgent: 'Googlebot/2.1 (+http://www.google.com/bot.html)', events: [{ kind: 'page_view', path: '/' }] } });
    expect(bot.statusCode).toBe(202);
    expect(bot.json().data.kept).toBe(0);
  });
});

describe('a visit', () => {
  it('carries an email click’s campaign to the pages after it, until another source arrives', async () => {
    const { campaignId, sendId } = await emailSend();
    const ip = '198.51.100.20';
    await service.record({ companyId: COMPANY, channelId, ip, userAgent: UA, events: [{ kind: 'page_view', path: '/shop/jacket', eid: sendId, utmSource: 'email', utmMedium: 'marketing', utmCampaign: campaignId }, { kind: 'product_view', path: '/shop/jacket', productId: randomUUID() }] });
    await service.record({ companyId: COMPANY, channelId, ip, userAgent: UA, events: [{ kind: 'add_to_cart', path: '/shop/jacket', productId: randomUUID() }] });
    await service.record({ companyId: COMPANY, channelId, ip, userAgent: UA, events: [{ kind: 'page_view', path: '/', referrer: 'https://l.facebook.com/' }] });
    const mine = (await events()).filter((e) => e.path !== '/shop');
    expect(mine.map((e) => [e.kind, e.source, e.emailCampaignId])).toEqual([
      ['page_view', 'email', campaignId],
      ['product_view', 'email', campaignId],
      ['add_to_cart', 'email', campaignId],
      ['page_view', 'social', null],
    ]);
    expect(new Set(mine.map((e) => e.visitor)).size).toBe(1);
    expect(mine[0]!.emailSendId).toBe(sendId);
  });

  it('paying on Mollie and coming back keeps the visit’s source for the order', async () => {
    const ip = '198.51.100.40';
    await service.record({ companyId: COMPANY, channelId, ip, userAgent: UA, events: [{ kind: 'page_view', path: '/shop/bag', referrer: 'https://www.google.co.uk/' }] });
    await service.record({ companyId: COMPANY, channelId, ip, userAgent: UA, events: [{ kind: 'page_view', path: '/checkout/return', referrer: 'https://www.mollie.com/checkout/credit-card/embedded/x' }] });
    await service.record({ companyId: COMPANY, channelId, ip, userAgent: UA, events: [{ kind: 'purchase', path: '/confirmation/o1', orderId: randomUUID() }] });
    const rows = (await events()).filter((e) => ['/shop/bag', '/checkout/return', '/confirmation/o1'].includes(e.path));
    expect(rows.map((e) => [e.path, e.source, e.referrerHost])).toEqual([
      ['/shop/bag', 'search', 'google.co.uk'],
      ['/checkout/return', 'search', 'google.co.uk'],
      ['/confirmation/o1', 'search', 'google.co.uk'],
    ]);
  });

  it('an unknown or test send is not credited to a campaign', async () => {
    const { sendId } = await emailSend();
    await getDb().update(emailSends).set({ kind: 'test' }).where(eq(emailSends.id, sendId));
    await service.record({ companyId: COMPANY, channelId, ip: '198.51.100.30', userAgent: UA, events: [{ kind: 'page_view', path: '/t', eid: sendId }, { kind: 'page_view', path: '/u', eid: randomUUID() }] });
    const rows = (await events()).filter((e) => e.path === '/t' || e.path === '/u');
    expect(rows.every((e) => e.source === 'email' && e.emailCampaignId === null)).toBe(true);
  });
});

describe('the daily visitor id', () => {
  it('differs by day and by person, and old salts are deleted', async () => {
    const day1 = await saltFor('2031-01-01');
    const day2 = await saltFor('2031-01-02');
    expect(day1).not.toBe(day2);
    expect(await saltFor('2031-01-01')).toBe(day1);
    expect(visitorHash(day1, '1.2.3.4', UA, channelId)).not.toBe(visitorHash(day2, '1.2.3.4', UA, channelId));
    expect(visitorHash(day1, '1.2.3.4', UA, channelId)).not.toBe(visitorHash(day1, '1.2.3.5', UA, channelId));
    await dropOldSalts(new Date('2031-01-03T12:00:00Z'));
    const left = (await getDb().select().from(webSalts).where(inArray(webSalts.day, ['2031-01-01', '2031-01-02']))).map((r) => r.day);
    expect(left).toEqual(['2031-01-02']);
    await getDb().delete(webSalts).where(eq(webSalts.day, '2031-01-02'));
  });
});
