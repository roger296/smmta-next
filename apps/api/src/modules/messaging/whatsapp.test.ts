/**
 * Phase 5 of docs/messaging/SPEC.md: WhatsApp through Twilio.
 *  - Twilio's request: whatsapp: addresses, a template by Content SID with
 *    its fill-ins;
 *  - the gate: marketing only as a marketing template, free text only in the
 *    24-hour reply window;
 *  - the sender with templates and free text;
 *  - the webhook: a message opens the window; STOP on WhatsApp;
 *  - templates in the admin; WhatsApp campaigns; the storefront box.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { resetEnvForTests } from '../../config/env.js';
import { channels, contactAddresses, contactBrands, emailCampaigns, emailContacts, emailSends, messageBrands, whatsappTemplates } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { defaultSettings } from '../email/lib/settings-defaults.js';
import { CampaignsService } from '../email/services/campaigns.service.js';
import { makeApiKey, makeContact, uniqueEmail } from '../email/testing.js';
import { brandForChannel, clearBrandCache, createBrand, updateBrand, type Brand } from './brands.service.js';
import { MessagingConsentService } from './consent.service.js';
import { MessagingContactsService } from './contacts.service.js';
import { canSendSms } from './sms-gate.js';
import { fillTemplate, processWhatsAppQueue } from './sms-sender.service.js';
import { twilioSignature, TwilioSmsTransport, type SmsTransport } from './twilio.js';

const RUN = randomUUID().slice(0, 8);
const COMPANY = getSingletonCompanyId();
const consent = new MessagingConsentService();
const people = new MessagingContactsService();
const WED_NOON = new Date('2026-11-04T12:00:00Z');
const hex32 = () => randomUUID().replace(/-/g, '');
const made = { sends: [] as string[], campaigns: [] as string[], templates: [] as string[], channel: '' };
let shop: Brand;
let marketingT: typeof whatsappTemplates.$inferSelect;
let utilityT: typeof whatsappTemplates.$inferSelect;
let app: FastifyInstance;
let token: string;

const randomNumber = () => `07700 900${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;

/** A contact with a WhatsApp number and the given WhatsApp consent. */
async function waContact(status: 'all' | 'transactional_only' = 'all') {
  const c = await makeContact({ initialStatus: 'all' });
  let added = await people.addAddress(c.id, 'whatsapp', randomNumber(), 'test');
  for (let i = 0; i < 20 && added.status !== 'added'; i++) added = await people.addAddress(c.id, 'whatsapp', randomNumber(), 'test');
  if (added.status !== 'added') throw new Error('no number');
  await consent.setStatus(c.id, 'whatsapp', status, { source: 'checkout', actor: 'person', evidence: { wording: 'Message me on WhatsApp' } });
  return { contact: c, number: added.address };
}

async function queue(contactId: string, cls: 'marketing' | 'service', data: Record<string, unknown>) {
  const [s] = await getDb()
    .insert(emailSends)
    .values({ companyId: COMPANY, contactId, brandId: shop.id, channel: 'whatsapp', class: cls, kind: 'manual', templateKey: 'whatsapp', idempotencyKey: `wa-test:${randomUUID()}`, data, notBefore: new Date('2020-01-01') })
    .returning();
  made.sends.push(s!.id);
  return s!;
}
const row = async (id: string) => (await getDb().select().from(emailSends).where(eq(emailSends.id, id)))[0]!;
const transport = () => ({ send: vi.fn<SmsTransport['send']>(async () => ({ sid: `SM${hex32()}` })) });

beforeAll(async () => {
  const [ch] = await getDb().insert(channels).values({ slug: `wa-${RUN}`, kind: 'STOREFRONT', displayName: 'WA test' }).returning();
  made.channel = ch!.id;
  await createBrand({ channelId: ch!.id, displayName: 'CleverDeals Filament Shop', fromEmail: 'sales@cleverdeals.net', baseUrl: `https://wa-${RUN}.example.com` });
  clearBrandCache();
  shop = (await brandForChannel(ch!.id))!;
  await updateBrand(shop.id, { whatsappSender: '+447700900999' });
  clearBrandCache();
  shop = (await brandForChannel(ch!.id))!;
  [marketingT] = await getDb()
    .insert(whatsappTemplates)
    .values({ companyId: COMPANY, brandId: shop.id, name: `Sale ${RUN}`, contentSid: `HX${hex32()}`, category: 'marketing', body: 'Hi {{1}}, our sale starts today: {{2}}', variables: 2 })
    .returning();
  [utilityT] = await getDb()
    .insert(whatsappTemplates)
    .values({ companyId: COMPANY, brandId: shop.id, name: `Back ${RUN}`, contentSid: `HX${hex32()}`, category: 'utility', body: '{{1}} is back in stock.', variables: 1 })
    .returning();
  made.templates.push(marketingT!.id, utilityT!.id);
  vi.stubEnv('TWILIO_AUTH_TOKEN', 'test-token');
  vi.stubEnv('TWILIO_WEBHOOK_URL', 'https://api.example.com/api/webhooks/twilio');
  resetEnvForTests();
  app = await buildApp();
  await app.ready();
  token = app.jwt.sign({ userId: 'admin-test', companyId: 'x', email: 'admin@example.com', roles: ['admin'] });
});

afterAll(async () => {
  const db = getDb();
  if (made.campaigns.length) {
    await db.delete(emailSends).where(inArray(emailSends.campaignId, made.campaigns));
    await db.delete(emailCampaigns).where(inArray(emailCampaigns.id, made.campaigns));
  }
  if (made.sends.length) await db.delete(emailSends).where(inArray(emailSends.id, made.sends));
  await db.delete(whatsappTemplates).where(inArray(whatsappTemplates.id, made.templates));
  await db.delete(contactBrands).where(eq(contactBrands.brandId, shop.id));
  await db.delete(messageBrands).where(eq(messageBrands.id, shop.id));
  await db.delete(channels).where(eq(channels.id, made.channel));
  clearBrandCache();
  await app.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetEnvForTests();
});

describe('Twilio request for WhatsApp', () => {
  it('uses whatsapp: addresses and sends a template by Content SID with its fill-ins', async () => {
    vi.stubEnv('TWILIO_ACCOUNT_SID', 'ACtest');
    resetEnvForTests();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ sid: 'SM1' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    await new TwilioSmsTransport().send({ channel: 'whatsapp', to: '+447700900123', body: 'ignored', sender: '+447700900999', contentSid: 'HXabc', contentVariables: { '1': 'Ada', '2': 'today' } });
    const body = new URLSearchParams(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.get('To')).toBe('whatsapp:+447700900123');
    expect(body.get('From')).toBe('whatsapp:+447700900999');
    expect(body.get('ContentSid')).toBe('HXabc');
    expect(JSON.parse(body.get('ContentVariables')!)).toEqual({ '1': 'Ada', '2': 'today' });
    expect(body.get('Body')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('fills a template’s wording for the record', () => {
    expect(fillTemplate('Hi {{1}}, sale: {{2}}', ['Ada', '20% off'])).toBe('Hi Ada, sale: 20% off');
    expect(fillTemplate('Hi {{1}}', [])).toBe('Hi {{1}}');
  });
});

describe('the WhatsApp gate', () => {
  const settings = defaultSettings();
  const ok = { address: '+447700900123', deliverability: 'ok' as const };
  const gate = (over: Partial<Parameters<typeof canSendSms>[0]>) =>
    canSendSms({ channel: 'whatsapp', class: 'marketing', consent: 'all', number: ok, optedOutOfBrand: false, lastMarketingAt: null, now: WED_NOON, settings, checkWindow: true, ...over });

  it('marketing only as a marketing template', () => {
    expect(gate({ template: { category: 'marketing' } })).toEqual({ ok: true });
    expect(gate({ template: { category: 'utility' } })).toMatchObject({ reason: 'needs_marketing_template' });
    expect(gate({ template: null, lastInboundAt: WED_NOON })).toMatchObject({ reason: 'needs_marketing_template' });
  });

  it('free text only inside the 24-hour window; templates any time', () => {
    expect(gate({ class: 'service', template: null })).toMatchObject({ reason: 'outside_24h_window' });
    expect(gate({ class: 'service', template: null, lastInboundAt: new Date(WED_NOON.getTime() - 3_600_000) })).toEqual({ ok: true });
    expect(gate({ class: 'service', template: null, lastInboundAt: new Date(WED_NOON.getTime() - 25 * 3_600_000) })).toMatchObject({ reason: 'outside_24h_window' });
    expect(gate({ class: 'service', template: { category: 'utility' } })).toEqual({ ok: true });
  });
});

describe('the sender', () => {
  it('sends a template through Twilio as WhatsApp, and records the filled wording', async () => {
    const t = await waContact('all');
    const s = await queue(t.contact.id, 'marketing', { template: { id: marketingT.id }, variables: ['Ada', 'https://shop.example.com/sale'] });
    const tr = transport();
    const r = await processWhatsAppQueue({ now: WED_NOON, mode: 'live', transport: tr, ids: [s.id] });
    expect(r.sent).toBe(1);
    expect(tr.send).toHaveBeenCalledWith(expect.objectContaining({ channel: 'whatsapp', to: t.number, sender: '+447700900999', contentSid: marketingT.contentSid, contentVariables: { '1': 'Ada', '2': 'https://shop.example.com/sale' } }));
    expect((await row(s.id)).subject).toBe('Hi Ada, our sale starts today: https://shop.example.com/sale');
  });

  it('drops free text outside the reply window, sends it inside', async () => {
    const t = await waContact('all');
    const s = await queue(t.contact.id, 'service', { text: 'Your parcel is on its way' });
    await processWhatsAppQueue({ now: WED_NOON, mode: 'live', transport: transport(), ids: [s.id] });
    expect(await row(s.id)).toMatchObject({ status: 'dropped', dropReason: 'whatsapp_outside_24h_window' });
    await getDb().update(contactAddresses).set({ lastInboundAt: new Date(WED_NOON.getTime() - 3_600_000) }).where(and(eq(contactAddresses.channel, 'whatsapp'), eq(contactAddresses.address, t.number)));
    const s2 = await queue(t.contact.id, 'service', { text: 'Your parcel is on its way' });
    const tr = transport();
    await processWhatsAppQueue({ now: WED_NOON, mode: 'live', transport: tr, ids: [s2.id] });
    expect(tr.send).toHaveBeenCalledWith(expect.objectContaining({ body: 'CleverDeals Filament Shop: Your parcel is on its way' }));
  });

  it('refuses while WHATSAPP_SEND_MODE is unset; a switched-off template is not sent', async () => {
    expect(await processWhatsAppQueue({ mode: null })).toMatchObject({ refused: 'send_mode_unset' });
    const t = await waContact('all');
    await getDb().update(whatsappTemplates).set({ isActive: false }).where(eq(whatsappTemplates.id, utilityT.id));
    const s = await queue(t.contact.id, 'service', { template: { id: utilityT.id }, variables: ['PLA Black'] });
    await processWhatsAppQueue({ now: WED_NOON, mode: 'live', transport: transport(), ids: [s.id] });
    expect(await row(s.id)).toMatchObject({ status: 'dropped', dropReason: 'render_failed' });
    await getDb().update(whatsappTemplates).set({ isActive: true }).where(eq(whatsappTemplates.id, utilityT.id));
  });
});

describe('the webhook for WhatsApp', () => {
  const URL = 'https://api.example.com/api/webhooks/twilio';
  const post = (params: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/webhooks/twilio', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(URL, params, 'test-token') }, payload: new URLSearchParams(params).toString() });

  it('a message opens the reply window; STOP withdraws WhatsApp consent only', async () => {
    const t = await waContact('all');
    await people.addAddress(t.contact.id, 'sms', t.number, 'test');
    await consent.setStatus(t.contact.id, 'sms', 'all', { source: 'checkout', actor: 'person' });
    await post({ MessageSid: `SM${hex32()}`, From: `whatsapp:${t.number}`, To: 'whatsapp:+447700900999', Body: 'Is the black PLA back?' });
    const [addr] = await getDb().select().from(contactAddresses).where(and(eq(contactAddresses.channel, 'whatsapp'), eq(contactAddresses.address, t.number)));
    expect(addr!.lastInboundAt).not.toBeNull();
    await post({ MessageSid: `SM${hex32()}`, From: `whatsapp:${t.number}`, To: 'whatsapp:+447700900999', Body: 'STOP' });
    expect(await consent.getStatus(t.contact.id, 'whatsapp')).toBe('transactional_only');
    expect(await consent.getStatus(t.contact.id, 'sms')).toBe('all');
  });
});

describe('templates and campaigns', () => {
  const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, ...(body !== undefined ? { payload: body as object } : {}) });
    return { status: res.statusCode, body: res.json() };
  };

  it('templates are added with their fill-ins counted; a bad or repeated SID is refused', async () => {
    const sid = `HX${hex32()}`;
    const added = await call('POST', '/messaging/whatsapp-templates', { name: `Restock ${RUN}`, contentSid: sid, category: 'utility', body: '{{1}} is back, and {{2}} too', brandId: shop.id });
    expect(added.status).toBe(200);
    made.templates.push(added.body.data.id);
    expect(added.body.data.variables).toBe(2);
    expect((await call('POST', '/messaging/whatsapp-templates', { name: 'Again', contentSid: sid, category: 'utility', body: 'x' })).status).toBe(409);
    expect((await call('POST', '/messaging/whatsapp-templates', { name: 'Bad', contentSid: 'nope', category: 'utility', body: 'x' })).status).toBe(400);
    const off = await call('PATCH', `/messaging/whatsapp-templates/${added.body.data.id}`, { isActive: false });
    expect(off.body.data.isActive).toBe(false);
  });

  it('a WhatsApp campaign needs a marketing template and its fill-ins, waits for approval, and expands', async () => {
    const svc = new CampaignsService();
    const yes = await waContact('all');
    const no = await waContact('transactional_only');
    const c = await svc.create({ kind: 'manual', name: `WA ${RUN}`, channel: 'whatsapp', templateId: utilityT.id, segment: { contact_ids: [yes.contact.id, no.contact.id] }, brandId: shop.id }, 'admin-user');
    made.campaigns.push(c.id);
    await expect(svc.schedule(c.id, { actor: 'admin-user', now: WED_NOON })).rejects.toThrow(/needs a marketing template/);
    await svc.update(c.id, { templateId: marketingT.id, templateVariables: ['there'] });
    await expect(svc.schedule(c.id, { actor: 'admin-user', now: WED_NOON })).rejects.toThrow(/needs 2 fill-in/);
    await svc.update(c.id, { templateVariables: ['there', 'https://shop.example.com/sale'] });
    const s = await svc.schedule(c.id, { actor: 'admin-user', now: WED_NOON, scheduledAt: WED_NOON });
    expect(s).toMatchObject({ status: 'pending_approval', audienceCount: 1 });
    await svc.approve(c.id, 'admin-user');
    await svc.expand(c.id, WED_NOON);
    const rows = await getDb().select().from(emailSends).where(eq(emailSends.campaignId, c.id));
    expect(rows).toEqual([expect.objectContaining({ channel: 'whatsapp', contactId: yes.contact.id, address: yes.number, data: { template: { id: marketingT.id }, variables: ['there', 'https://shop.example.com/sale'] } })]);
  });

  it('the storefront records the WhatsApp box', async () => {
    const key = await makeApiKey(['storefront:write']);
    try {
      const email = uniqueEmail('wame');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/storefront/messaging/consent',
        headers: { authorization: `Bearer ${key.raw}` },
        payload: { email, channel: 'whatsapp', phone: randomNumber(), wording: 'Message me offers on WhatsApp from CleverDeals shops.' },
      });
      expect([200, 409]).toContain(res.statusCode);
      if (res.statusCode === 200) {
        const [c] = await getDb().select().from(emailContacts).where(eq(emailContacts.email, email));
        expect(await consent.getStatus(c!.id, 'whatsapp')).toBe('all');
      }
    } finally {
      await key.remove();
    }
  });
});
