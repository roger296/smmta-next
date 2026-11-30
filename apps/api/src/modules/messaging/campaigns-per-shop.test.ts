/**
 * Phase 2 of docs/messaging/SPEC.md: campaigns per shop and audiences as
 * rule trees.
 *  - rule trees pick the right people, saved audiences nest, bad trees are refused;
 *  - an email sent as a shop carries its name, colours, links, From and
 *    unsubscribe address; mail with no shop is unchanged;
 *  - a campaign's shop sets the audience's opt-outs and follows its A/B variant;
 *  - the unsubscribe and preferences pages offer "this shop" and "everything";
 *  - the admin routes for shops, lists, audiences and contact channels;
 *  - the MCP tools for shops and audiences.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import {
  channels,
  contactBrandOptouts,
  contactBrands,
  contactLists,
  emailCampaigns,
  emailContacts,
  emailSends,
  messageAudiences,
  messageBrands,
} from '../../db/schema/index.js';
import { segmentContacts } from '../email/services/audience.service.js';
import { CampaignsService } from '../email/services/campaigns.service.js';
import { AbService } from '../email/services/ab.service.js';
import { processQueue } from '../email/services/sender.service.js';
import { senderIdentity } from '../email/lib/identity.js';
import { storefrontBaseUrl } from '../email/lib/config.js';
import { withShop } from '../email/lib/shop-scope.js';
import { publicPageLimiter } from '../email/public/public.routes.js';
import { EMAIL_TOOLS } from '../email/mcp/tools.js';
import { clearRenderCache, renderTemplate, shopFor } from '../email/templates/render.js';
import { makeContact } from '../email/testing.js';
import { AudienceRuleError } from './audience-rules.js';
import { AudiencesService } from './audiences.service.js';
import { brandForChannel, clearBrandCache, createBrand, shopAtStorefrontUrl, type Brand } from './brands.service.js';
import { MessagingConsentService } from './consent.service.js';
import { MessagingContactsService } from './contacts.service.js';

const RUN = randomUUID().slice(0, 8);
const consent = new MessagingConsentService();
const people = new MessagingContactsService();
const audiences = new AudiencesService();
const made = { channels: [] as string[], audiences: [] as string[], campaigns: [] as string[] };
let app: FastifyInstance;
let token: string;

async function makeShop(slug: string, extra: Partial<Parameters<typeof createBrand>[0]> = {}): Promise<Brand> {
  const [ch] = await getDb()
    .insert(channels)
    .values({ slug: `${slug}-${RUN}`, kind: 'STOREFRONT', displayName: `Test ${slug}` })
    .returning();
  made.channels.push(ch!.id);
  await createBrand({ channelId: ch!.id, displayName: `CleverDeals ${slug} ${RUN}`, fromEmail: 'sales@cleverdeals.net', baseUrl: `https://${slug}-${RUN}.example.com/`, ...extra });
  clearBrandCache();
  return (await brandForChannel(ch!.id))!;
}

const tool = (name: string) => EMAIL_TOOLS.find((t) => t.name === name)!;
const ctx = { actor: 'claude', canApprove: false };
const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown) => {
  const res = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, ...(body !== undefined ? { payload: body as object } : {}) });
  return { status: res.statusCode, body: res.json() };
};

let filament: Brand;
let clothes: Brand;
let wine: Brand;
/** a: filament only · b: both · c: clothes only · d: none · e: filament, on the "Wine club" list */
const p: Record<'a' | 'b' | 'c' | 'd' | 'e', string> = { a: '', b: '', c: '', d: '', e: '' };
const ids = () => Object.values(p);
const only = (tree: Record<string, unknown>) => ({ all: [{ contact_ids: ids() }, tree] });
const who = async (tree: Record<string, unknown>) => {
  const rows = await segmentContacts(only(tree));
  return Object.entries(p)
    .filter(([, id]) => rows.some((r) => r.id === id))
    .map(([k]) => k)
    .sort()
    .join('');
};

beforeAll(async () => {
  filament = await makeShop('fil', { theme: { accent: '#112233' } });
  clothes = await makeShop('clo', { theme: { accent: '#E8537A', button: '#E8537A' }, logoUrl: 'https://img.example.com/clothes.png', footerNote: 'Made with love in Macclesfield.' });
  wine = await makeShop('wine');
  for (const k of Object.keys(p) as Array<keyof typeof p>) p[k] = (await makeContact({ initialStatus: 'all' })).id;
  const when = new Date('2026-10-01T10:00:00Z');
  await people.recordOrder(p.a, filament.id, when);
  await people.recordOrder(p.b, filament.id, when);
  await people.recordOrder(p.b, clothes.id, when);
  await people.recordOrder(p.c, clothes.id, when);
  await people.recordOrder(p.e, filament.id, when);
  await people.connect(p.d, wine.id, 'signup');
  await getDb().update(emailContacts).set({ lists: [`Wine club ${RUN}`] }).where(eq(emailContacts.id, p.e));
  app = await buildApp();
  await app.ready();
  token = app.jwt.sign({ userId: 'admin-test', companyId: 'x', email: 'admin@example.com', roles: ['admin'] });
});

afterAll(async () => {
  const db = getDb();
  if (made.campaigns.length) {
    await db.delete(emailSends).where(inArray(emailSends.campaignId, made.campaigns));
    await db.update(emailCampaigns).set({ variantOf: null }).where(inArray(emailCampaigns.id, made.campaigns));
    await db.delete(emailCampaigns).where(inArray(emailCampaigns.id, made.campaigns));
  }
  await db.delete(messageAudiences).where(inArray(messageAudiences.name, (await db.select().from(messageAudiences)).map((a) => a.name).filter((n) => n.includes(RUN))));
  const brandIds = (await db.select({ id: messageBrands.id }).from(messageBrands).where(inArray(messageBrands.channelId, made.channels))).map((b) => b.id);
  if (brandIds.length) {
    await db.delete(contactBrands).where(inArray(contactBrands.brandId, brandIds));
    await db.delete(contactBrandOptouts).where(inArray(contactBrandOptouts.brandId, brandIds));
    await db.update(contactLists).set({ defaultBrandId: null }).where(inArray(contactLists.defaultBrandId, brandIds));
    await db.update(emailSends).set({ brandId: null }).where(inArray(emailSends.brandId, brandIds));
    await db.update(emailCampaigns).set({ brandId: null }).where(inArray(emailCampaigns.brandId, brandIds));
    await db.delete(messageBrands).where(inArray(messageBrands.id, brandIds));
  }
  await db.delete(contactLists).where(eq(contactLists.name, `Wine club ${RUN}`));
  await db.delete(channels).where(inArray(channels.id, made.channels));
  clearBrandCache();
  await app.close();
});

describe('rule trees', () => {
  it('customers of one shop who never bought from another', async () => {
    expect(await who({ all: [{ customer_of: filament.channelSlug }], none: [{ customer_of: clothes.channelSlug }] })).toBe('ae');
  });

  it('customers of both shops who never used a third', async () => {
    expect(await who({ all: [{ customer_of: filament.channelSlug }, { customer_of: clothes.channelSlug }], none: [{ connected_to: wine.channelSlug }] })).toBe('b');
  });

  it('any of several, lists, and a shop named by its display name', async () => {
    expect(await who({ any: [{ customer_of: [clothes.channelSlug] }, { on_list: `Wine club ${RUN}` }] })).toBe('bce');
    expect(await who({ connected_to: wine.displayName })).toBe('d');
  });

  it('the flat segment still works', async () => {
    expect(await who({ status: 'all' })).toBe('abcde');
    // …and nests inside a tree as it is.
    expect(await who({ all: [{ status: 'all', lists_any: [`Wine club ${RUN}`] }] })).toBe('e');
    expect(await who({ none: [{ lists_any: [`Wine club ${RUN}`] }] })).toBe('abcd');
  });

  it('a saved audience is used by name inside another tree', async () => {
    const saved = await audiences.create({ name: `Filament only ${RUN}`, tree: { all: [{ customer_of: filament.channelSlug }], none: [{ customer_of: clothes.channelSlug }] } }, 'test');
    expect(saved.summary).toMatch(/customer of .* AND NOT customer of/);
    expect(await who({ all: [{ audience: saved.name }], none: [{ on_list: `Wine club ${RUN}` }] })).toBe('a');
  });

  it('refuses unknown rules, unknown shops and an audience that includes itself', async () => {
    await expect(who({ bought_from: 'x' })).rejects.toThrow(/unknown rule/);
    await expect(audiences.create({ name: `Bad ${RUN}`, tree: { customer_of: 'no-such-shop' } }, 'test')).rejects.toThrow(/no shop "no-such-shop"/);
    const a = await audiences.create({ name: `Loop A ${RUN}`, tree: { customer_of: filament.channelSlug } }, 'test');
    const b = await audiences.create({ name: `Loop B ${RUN}`, tree: { audience: a.name } }, 'test');
    await expect(audiences.update(a.id, { tree: { audience: b.name } })).rejects.toThrow(AudienceRuleError);
    await expect(audiences.update(a.id, { tree: { audience: b.id } })).rejects.toThrow(/refers to itself/);
    // B uses A, so A can't go.
    await expect(audiences.remove(a.id)).rejects.toThrow(/uses this audience/);
    await audiences.remove(b.id);
    await audiences.remove(a.id);
  });
});

describe('emails sent as a shop', () => {
  beforeEach(() => clearRenderCache());
  const contact = { id: 'c', unsubscribeToken: 'tok123', isTrade: false };
  const blocks = { blocks: [{ type: 'Hero', props: { heading: 'Hi', body: 'New in', ctaUrl: '/shop/new', ctaLabel: 'Shop now' } }] };

  it('carries the shop’s name, logo, colours, footer note and links', async () => {
    const shop = await shopFor(clothes.id);
    const r = await renderTemplate({ templateKey: 'manual', cls: 'marketing', kind: 'manual', data: blocks as never, contact, sendId: 's1', shop });
    const base = clothes.baseUrl.replace(/\/+$/, '');
    expect(r.html).toContain('https://img.example.com/clothes.png');
    expect(r.html).toContain('Made with love in Macclesfield.');
    expect(r.html).toMatch(/#E8537A/i);
    expect(r.html).toContain(`${base}/email/u/tok123/${clothes.channelSlug}`);
    expect(r.html).toContain(`${base}/email/preferences/tok123/${clothes.channelSlug}`);
    expect(r.html).not.toContain('filament.cleverdeals.net');
  });

  it('keeps two shops’ renders apart in the cache', async () => {
    const a = await renderTemplate({ templateKey: 'manual', cls: 'marketing', kind: 'manual', data: blocks as never, contact, sendId: 's1', shop: await shopFor(filament.id) });
    const b = await renderTemplate({ templateKey: 'manual', cls: 'marketing', kind: 'manual', data: blocks as never, contact, sendId: 's1', shop: await shopFor(clothes.id) });
    expect(a.html).toContain(filament.displayName);
    expect(b.html).toContain(clothes.displayName);
    expect(a.html).not.toContain(clothes.displayName);
  });

  it('mail with no shop takes the shop at STOREFRONT_BASE_URL, or nothing', async () => {
    const here = await shopAtStorefrontUrl();
    expect(here?.baseUrl.replace(/\/+$/, '') ?? storefrontBaseUrl()).toBe(storefrontBaseUrl());
    const r = await renderTemplate({ templateKey: 'manual', cls: 'marketing', kind: 'manual', data: blocks as never, contact, sendId: 's1' });
    expect(r.html).toContain(`${storefrontBaseUrl()}/email/u/tok123`);
    expect(withShop(null, () => storefrontBaseUrl())).toBe(storefrontBaseUrl());
  });

  it('is From the shop when its address is on the authenticated domain, else keeps the main From', async () => {
    const same = await senderIdentity(clothes.id, {});
    expect(same).toMatchObject({ fromName: clothes.displayName, fromAddress: 'sales@cleverdeals.net' });
    const other = await makeShop('other', { fromEmail: 'hello@elsewhere.example.org' });
    const diff = await senderIdentity(other.id, {});
    expect(diff.fromAddress).toBe('sales@cleverdeals.net');
    expect(diff.replyTo).toBe('hello@elsewhere.example.org');
  });

  it('the sender sends a campaign’s mail as its shop, with the shop’s unsubscribe header', async () => {
    const c = await new CampaignsService().create({ kind: 'manual', name: `Clothes ${RUN}`, segment: { contact_ids: [p.c] }, subject: 'Hello', content: [{ type: 'Text', props: { body: 'New in' } }], brandId: clothes.id }, 'test');
    made.campaigns.push(c.id);
    const [send] = await getDb()
      .insert(emailSends)
      .values({ companyId: c.companyId, campaignId: c.id, contactId: p.c, brandId: clothes.id, class: 'marketing', kind: 'manual', templateKey: 'manual', idempotencyKey: `shop:${RUN}`, notBefore: new Date('2020-01-01') })
      .returning();
    const transport = { send: vi.fn(async (_p: unknown) => ({ messageId: 'm1' })) };
    await processQueue({ now: new Date('2026-11-05T10:00:00Z'), mode: 'sandbox', transport });
    const [row] = await getDb().select().from(emailSends).where(eq(emailSends.id, send!.id));
    expect({ status: row!.status, dropReason: row!.dropReason }).toEqual({ status: 'sent', dropReason: null });
    const payload = transport.send.mock.calls.map((x) => x[0] as Record<string, any>).find((x) => JSON.stringify(x).includes(send!.id));
    expect(payload).toBeDefined();
    expect(JSON.stringify(payload)).toContain(clothes.displayName);
    const base = clothes.baseUrl.replace(/\/+$/, '');
    expect(JSON.stringify(payload)).toContain(base);
    expect(JSON.stringify(payload)).toContain(`<${base}/email/u/`);
    // A real 'sent' row would count in other tests' 7-day deliverability figures.
    await getDb().delete(emailSends).where(eq(emailSends.id, send!.id));
  });
});

describe('campaigns per shop', () => {
  const svc = new CampaignsService();

  it('defaults to the main shop, takes another, refuses a switched-off one', async () => {
    const def = await svc.create({ kind: 'manual', name: `Default ${RUN}`, segment: {} }, 'test');
    made.campaigns.push(def.id);
    expect(def.brandId).not.toBeNull();
    const c = await svc.create({ kind: 'manual', name: `Wine ${RUN}`, segment: {}, brandId: wine.id }, 'test');
    made.campaigns.push(c.id);
    expect(c.brandId).toBe(wine.id);
    await getDb().update(messageBrands).set({ isActive: false }).where(eq(messageBrands.id, wine.id));
    clearBrandCache();
    await expect(svc.create({ kind: 'manual', name: `Off ${RUN}`, segment: {}, brandId: wine.id }, 'test')).rejects.toThrow(/switched off/);
    await getDb().update(messageBrands).set({ isActive: true }).where(eq(messageBrands.id, wine.id));
    clearBrandCache();
  });

  it('an A/B variant goes out as the same shop, and follows a change', async () => {
    const a = await svc.create({ kind: 'manual', name: `AB ${RUN}`, segment: {}, subject: 'A', brandId: clothes.id }, 'test');
    made.campaigns.push(a.id);
    const b = await new AbService().createVariant(a.id, 'B', 'test');
    made.campaigns.push(b.id);
    expect(b.brandId).toBe(clothes.id);
    await svc.update(a.id, { brandId: filament.id });
    expect((await svc.get(b.id)).brandId).toBe(filament.id);
  });

  it('leaves out people who opted out of the shop, not of others', async () => {
    await consent.setOptOut(p.b, clothes.id, 'email', true, 'test');
    const tree = only({ customer_of: clothes.channelSlug });
    const asClothes = await call('POST', '/email/segments/preview', { segment: tree, brandId: clothes.id });
    const asFilament = await call('POST', '/email/segments/preview', { segment: tree, brandId: filament.id });
    expect(asClothes.body.data.matched).toBe(2);
    expect(asClothes.body.data.excluded.brand_opt_out).toBe(1);
    expect(asFilament.body.data.excluded.brand_opt_out).toBeUndefined();
    await consent.setOptOut(p.b, clothes.id, 'email', false, 'test');
  });
});

describe('unsubscribe and preferences per shop', () => {
  beforeEach(() => publicPageLimiter.reset());
  const form = { 'content-type': 'application/x-www-form-urlencoded' };

  it('offers this shop or everything, and "this shop" leaves other shops alone', async () => {
    const c = await makeContact({ initialStatus: 'all' });
    const page = await app.inject({ method: 'GET', url: `/email/u/${c.unsubscribeToken}/${clothes.channelSlug}` });
    expect(page.body).toContain(`Stop emails from ${clothes.displayName}`);
    expect(page.body).toContain('Stop all CleverDeals marketing email');
    expect(page.body).toContain('#E8537A');
    const res = await app.inject({ method: 'POST', url: `/email/u/${c.unsubscribeToken}/${clothes.channelSlug}`, headers: form, payload: 'confirm=1&scope=shop' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`${clothes.displayName} will not send you marketing emails`);
    expect(await consent.isOptedOut(c.id, clothes.id, 'email')).toBe(true);
    const [after] = await getDb().select().from(emailContacts).where(eq(emailContacts.id, c.id));
    expect(after!.marketingStatus).toBe('all');
  });

  it('"everything" unsubscribes from all marketing', async () => {
    const c = await makeContact({ initialStatus: 'all' });
    await app.inject({ method: 'POST', url: `/email/u/${c.unsubscribeToken}/${clothes.channelSlug}`, headers: form, payload: 'confirm=1&scope=all' });
    const [after] = await getDb().select().from(emailContacts).where(eq(emailContacts.id, c.id));
    expect(after!.marketingStatus).toBe('transactional_only');
  });

  it('one-click from a shop’s email opts out of that shop; an old link still stops everything', async () => {
    const c = await makeContact({ initialStatus: 'all' });
    const r = await app.inject({ method: 'POST', url: `/email/u/${c.unsubscribeToken}/${clothes.channelSlug}`, headers: form, payload: 'List-Unsubscribe=One-Click' });
    expect(r.statusCode).toBe(200);
    expect(await consent.isOptedOut(c.id, clothes.id, 'email')).toBe(true);
    expect((await getDb().select().from(emailContacts).where(eq(emailContacts.id, c.id)))[0]!.marketingStatus).toBe('all');
    await app.inject({ method: 'POST', url: `/email/u/${c.unsubscribeToken}`, headers: form, payload: 'List-Unsubscribe=One-Click' });
    expect((await getDb().select().from(emailContacts).where(eq(emailContacts.id, c.id)))[0]!.marketingStatus).toBe('transactional_only');
  });

  it('an unknown shop in the link falls back to the plain page', async () => {
    const c = await makeContact({ initialStatus: 'all' });
    const page = await app.inject({ method: 'GET', url: `/email/u/${c.unsubscribeToken}/no-such-shop` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Unsubscribe from marketing emails?');
  });

  it('the preferences page lists the shops, and unticking one opts out of it', async () => {
    const c = await makeContact({ initialStatus: 'all' });
    const page = await app.inject({ method: 'GET', url: `/email/preferences/${c.unsubscribeToken}/${filament.channelSlug}` });
    expect(page.body).toContain(`Emails from ${clothes.displayName}`);
    const ticked = [filament.channelSlug, wine.channelSlug];
    const shopsActive = (await getDb().select().from(messageBrands)).filter((b) => b.isActive);
    expect(shopsActive.length).toBeGreaterThan(1);
    const body = ['marketing=1', 'digest=1', 'shops_shown=1', ...ticked.map((s) => `shop=${s}`)].join('&');
    await app.inject({ method: 'POST', url: `/email/preferences/${c.unsubscribeToken}/${filament.channelSlug}`, headers: form, payload: body });
    expect(await consent.isOptedOut(c.id, clothes.id, 'email')).toBe(true);
    expect(await consent.isOptedOut(c.id, filament.id, 'email')).toBe(false);
    // Ticking it again opts back in.
    await app.inject({ method: 'POST', url: `/email/preferences/${c.unsubscribeToken}`, headers: form, payload: [body, `shop=${clothes.channelSlug}`].join('&') });
    expect(await consent.isOptedOut(c.id, clothes.id, 'email')).toBe(false);
  });
});

describe('admin routes', () => {
  it('lists, edits and adds shops', async () => {
    const list = await call('GET', '/messaging/shops');
    expect(list.status).toBe(200);
    expect(list.body.data.shops.map((s: Brand) => s.id)).toEqual(expect.arrayContaining([filament.id, clothes.id]));
    const edit = await call('PATCH', `/messaging/shops/${wine.id}`, { footerNote: 'Drink responsibly.', theme: { accent: '#7A1F3D' } });
    expect(edit.status).toBe(200);
    expect(edit.body.data).toMatchObject({ footerNote: 'Drink responsibly.', theme: { accent: '#7A1F3D' } });
    expect((await call('PATCH', `/messaging/shops/${wine.id}`, { theme: { accent: 'red' } })).status).toBe(400);
    expect((await call('PATCH', `/messaging/shops/${wine.id}`, { baseUrl: 'http://wine.example.com' })).status).toBe(400);
    const [ch] = await getDb().insert(channels).values({ slug: `new-${RUN}`, kind: 'STOREFRONT', displayName: 'New' }).returning();
    made.channels.push(ch!.id);
    const added = await call('POST', '/messaging/shops', { channelId: ch!.id, displayName: `New shop ${RUN}`, fromEmail: 'sales@cleverdeals.net', baseUrl: `https://new-${RUN}.example.com` });
    expect(added.status).toBe(200);
    const again = await call('POST', '/messaging/shops', { channelId: ch!.id, displayName: 'Again', fromEmail: 'sales@cleverdeals.net', baseUrl: 'https://x.example.com' });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/already has a shop/);
    expect((await call('POST', '/messaging/shops', { channelId: randomUUID(), displayName: 'Nowhere', fromEmail: 'sales@cleverdeals.net', baseUrl: 'https://y.example.com' })).status).toBe(404);
  });

  it('sets a list’s usual shop', async () => {
    const r = await call('PUT', `/messaging/lists/${encodeURIComponent(`Wine club ${RUN}`)}`, { defaultBrandId: wine.id });
    expect(r.status).toBe(200);
    const lists = await call('GET', '/messaging/lists');
    expect(lists.body.data.find((l: { name: string }) => l.name === `Wine club ${RUN}`)).toMatchObject({ contacts: 1, shopName: wine.displayName });
  });

  it('saves, previews, edits and deletes audiences, and explains a bad tree', async () => {
    const created = await call('POST', '/messaging/audiences', { name: `Both shops ${RUN}`, tree: { all: [{ customer_of: filament.channelSlug }, { customer_of: clothes.channelSlug }] } });
    expect(created.status).toBe(200);
    const preview = await call('POST', '/messaging/audiences/preview', { tree: only({ audience: `Both shops ${RUN}` }), brandId: filament.id });
    expect(preview.body.data).toMatchObject({ count: 1, matched: 1 });
    const bad = await call('POST', '/messaging/audiences/preview', { tree: { customer_of: 'nope' } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/no shop "nope"/);
    const edited = await call('PATCH', `/messaging/audiences/${created.body.data.id}`, { description: 'Cross-sell' });
    expect(edited.body.data.description).toBe('Cross-sell');
    expect((await call('GET', '/messaging/rules')).body.data.map((r: { key: string }) => r.key)).toContain('customer_of');
    expect((await call('DELETE', `/messaging/audiences/${created.body.data.id}`)).body.data.deleted).toBe(true);
  });

  it('shows a contact’s shops and channels and opts them out of one shop', async () => {
    const view = await call('GET', `/messaging/contacts/${p.b}`);
    expect(view.status).toBe(200);
    expect(view.body.data.consent.email).toBe('all');
    expect(view.body.data.shops.map((s: { brandId: string }) => s.brandId).sort()).toEqual([filament.id, clothes.id].sort());
    const out = await call('PUT', `/messaging/contacts/${p.b}/opt-outs`, { brandId: wine.id, channel: 'email', optedOut: true });
    expect(out.status).toBe(200);
    expect(await consent.isOptedOut(p.b, wine.id, 'email')).toBe(true);
    await consent.setOptOut(p.b, wine.id, 'email', false, 'test');
    const sms = await call('PUT', `/messaging/contacts/${p.b}/consent`, { channel: 'sms', status: 'never', reason: 'asked by phone', confirm: true });
    expect(sms.status).toBe(200);
    expect(await consent.getStatus(p.b, 'sms')).toBe('never');
    expect((await call('GET', `/messaging/contacts/${randomUUID()}`)).status).toBe(404);
  });
});

describe('MCP tools', () => {
  it('lists shops, saves and lists audiences, and previews as a shop', async () => {
    const shops = (await tool('email_list_shops').handler({}, ctx)) as { shops: Array<{ slug: string }> };
    expect(shops.shops.map((s) => s.slug)).toEqual(expect.arrayContaining([filament.channelSlug, clothes.channelSlug]));
    const name = `Claude cross-sell ${RUN}`;
    await tool('email_save_audience').handler({ name, tree: { all: [{ customer_of: filament.channelSlug }], none: [{ customer_of: clothes.channelSlug }] } }, ctx);
    // Saving the same name replaces the rules.
    await tool('email_save_audience').handler({ name, tree: { customer_of: clothes.channelSlug } }, ctx);
    const listed = (await tool('email_list_audiences').handler({}, ctx)) as Array<{ name: string; summary: string }>;
    expect(listed.find((a) => a.name === name)!.summary).toBe(`customer of ${clothes.channelSlug}`);
    const preview = (await tool('email_preview_segment').handler({ segment: only({ audience: name }), class: 'marketing', kind: 'manual', shop: clothes.channelSlug }, ctx)) as { matched: number };
    expect(preview.matched).toBe(2);
    await expect(tool('email_preview_segment').handler({ segment: {}, class: 'marketing', kind: 'manual', shop: 'nope' }, ctx)).rejects.toThrow(/no shop/);
    expect(await tool('email_delete_audience').handler({ audience: name }, ctx)).toEqual({ deleted: name });
  });

  it('creates a campaign as a shop and opts a contact out of one shop', async () => {
    const c = (await tool('email_create_campaign').handler({ name: `MCP ${RUN}`, kind: 'manual', class: 'marketing', segment: {}, subject: '', template_key: 'manual', content: [], send_window_minutes: 0, shop: clothes.displayName }, ctx)) as { id: string; brandId: string };
    made.campaigns.push(c.id);
    expect(c.brandId).toBe(clothes.id);
    await tool('email_set_shop_opt_out').handler({ contact_id: p.a, shop: wine.channelSlug, channel: 'email', opted_out: true, reason: 'asked' }, ctx);
    expect(await consent.isOptedOut(p.a, wine.id, 'email')).toBe(true);
  });
});
