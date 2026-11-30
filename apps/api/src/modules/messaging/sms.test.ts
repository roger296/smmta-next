/**
 * Phase 4 of docs/messaging/SPEC.md: SMS through Twilio.
 *  - length counting, wording, STOP / START keywords, Twilio's signature;
 *  - the SMS gate: consent per class, the number, opt-outs, Sundays, quiet hours;
 *  - the sender in each mode, deferrals, Twilio errors;
 *  - the webhook: signatures, delivery reports, STOP and START;
 *  - SMS campaigns: audience, approval, expansion;
 *  - the storefront's "Text me offers" box.
 * Numbers are in Ofcom's drama range (07700 900xxx).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { resetEnvForTests } from '../../config/env.js';
import { channels, contactAddresses, contactBrands, emailCampaigns, emailContacts, emailEvents, emailSends, messageBrands } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { defaultSettings } from '../email/lib/settings-defaults.js';
import { CampaignsService } from '../email/services/campaigns.service.js';
import { makeApiKey, makeContact, uniqueEmail } from '../email/testing.js';
import { brandForChannel, clearBrandCache, createBrand, updateBrand, type Brand } from './brands.service.js';
import { MessagingConsentService } from './consent.service.js';
import { MessagingContactsService } from './contacts.service.js';
import { composeSms, keywordOf, smsLength } from './sms.js';
import { canSendSms } from './sms-gate.js';
import { processSmsQueue } from './sms-sender.service.js';
import { twilioSignature, TwilioError, verifyTwilioSignature, type SmsTransport } from './twilio.js';

const RUN = randomUUID().slice(0, 8);
const COMPANY = getSingletonCompanyId();
const consent = new MessagingConsentService();
const people = new MessagingContactsService();
const WED_NOON = new Date('2026-11-04T12:00:00Z');
const made = { channels: [] as string[], sends: [] as string[], campaigns: [] as string[] };
let shop: Brand;
/** A UK mobile number in Ofcom's drama range, 07700 900000–900999. */
const randomNumber = () => `07700 900${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;

/** A contact with an SMS number and the given SMS consent. */
async function texter(status: 'all' | 'transactional_only' | 'none' = 'all') {
  const c = await makeContact({ initialStatus: 'all' });
  let added = await people.addAddress(c.id, 'sms', randomNumber(), 'test');
  // A clash with another suite's number: try fresh ones.
  for (let i = 0; i < 20 && added.status !== 'added'; i++) added = await people.addAddress(c.id, 'sms', randomNumber(), 'test');
  if (added.status !== 'added') throw new Error(`could not give the contact a number: ${added.status}`);
  if (status === 'none') await consent.ensureNoConsent(c.id, 'sms', 'customer_record');
  else await consent.setStatus(c.id, 'sms', status, { source: 'checkout', actor: 'person', evidence: { wording: 'Text me offers' } });
  return { contact: c, number: added.address };
}

async function queueSms(contactId: string, cls: 'marketing' | 'service' | 'order_required', text = 'New hoodies are in') {
  const [s] = await getDb()
    .insert(emailSends)
    .values({ companyId: COMPANY, contactId, brandId: shop.id, channel: 'sms', class: cls, kind: 'manual', templateKey: 'sms', idempotencyKey: `sms-test:${randomUUID()}`, data: { text }, notBefore: new Date('2020-01-01') })
    .returning();
  made.sends.push(s!.id);
  return s!;
}

const row = async (id: string) => (await getDb().select().from(emailSends).where(eq(emailSends.id, id)))[0]!;

beforeAll(async () => {
  const [ch] = await getDb().insert(channels).values({ slug: `sms-${RUN}`, kind: 'STOREFRONT', displayName: 'SMS test' }).returning();
  made.channels.push(ch!.id);
  await createBrand({ channelId: ch!.id, displayName: 'CleverDeals Clothes Shop', fromEmail: 'sales@cleverdeals.net', baseUrl: `https://sms-${RUN}.example.com` });
  clearBrandCache();
  shop = (await brandForChannel(ch!.id))!;
  await updateBrand(shop.id, { smsSender: 'MG0123456789abcdef0123456789abcdef' });
  clearBrandCache();
  shop = (await brandForChannel(ch!.id))!;
});

afterAll(async () => {
  const db = getDb();
  if (made.campaigns.length) {
    await db.delete(emailSends).where(inArray(emailSends.campaignId, made.campaigns));
    await db.delete(emailCampaigns).where(inArray(emailCampaigns.id, made.campaigns));
  }
  if (made.sends.length) {
    await db.delete(emailEvents).where(inArray(emailEvents.sendId, made.sends));
    await db.delete(emailSends).where(inArray(emailSends.id, made.sends));
  }
  await db.delete(contactBrands).where(eq(contactBrands.brandId, shop.id));
  await db.update(emailSends).set({ brandId: null }).where(eq(emailSends.brandId, shop.id));
  await db.delete(messageBrands).where(eq(messageBrands.id, shop.id));
  await db.delete(channels).where(inArray(channels.id, made.channels));
  clearBrandCache();
  vi.unstubAllEnvs();
  resetEnvForTests();
});

describe('text and keywords', () => {
  it('counts parts as the networks do', () => {
    expect(smsLength('a'.repeat(160))).toMatchObject({ encoding: 'GSM-7', segments: 1, remaining: 0 });
    expect(smsLength('a'.repeat(161))).toMatchObject({ segments: 2 });
    expect(smsLength('[]'.repeat(40))).toMatchObject({ units: 160, segments: 1 });
    expect(smsLength('Café 😀')).toMatchObject({ encoding: 'UCS-2', segments: 1 });
  });

  it('names the shop and adds the STOP line to marketing only, once', () => {
    expect(composeSms({ shopName: 'CleverDeals Clothes Shop', text: 'New in', marketing: true })).toBe('CleverDeals Clothes Shop: New in Reply STOP to opt out');
    expect(composeSms({ shopName: 'CleverDeals Clothes Shop', text: 'CleverDeals Clothes Shop: on its way', marketing: false })).toBe('CleverDeals Clothes Shop: on its way');
    expect(composeSms({ shopName: 'X', text: 'Sale. Reply STOP to end', marketing: true })).toBe('X: Sale. Reply STOP to end');
  });

  it('knows the opt-out and opt-in words', () => {
    expect(keywordOf(' stop ')).toBe('stop');
    expect(keywordOf('Unsubscribe.')).toBe('stop');
    expect(keywordOf('START')).toBe('start');
    expect(keywordOf('stop sending me hoodies')).toBeNull();
  });

  it('signs and checks requests as Twilio does', () => {
    const url = 'https://api.example.com/api/webhooks/twilio';
    const params = { MessageSid: 'SM1', MessageStatus: 'delivered', To: '+447700900123' };
    const sig = twilioSignature(url, params, 'secret');
    expect(verifyTwilioSignature(url, params, sig, 'secret')).toBe(true);
    expect(verifyTwilioSignature(url, { ...params, MessageStatus: 'failed' }, sig, 'secret')).toBe(false);
    expect(verifyTwilioSignature(`${url}?x=1`, params, sig, 'secret')).toBe(false);
    expect(verifyTwilioSignature(url, params, undefined, 'secret')).toBe(false);
  });
});

describe('the SMS gate', () => {
  const settings = defaultSettings();
  const ok = { address: '+447700900123', deliverability: 'ok' as const };
  const gate = (over: Partial<Parameters<typeof canSendSms>[0]>) =>
    canSendSms({ class: 'marketing', consent: 'all', number: ok, optedOutOfBrand: false, lastMarketingAt: null, now: WED_NOON, settings, checkWindow: true, ...over });

  it('follows the class table', () => {
    expect(gate({})).toEqual({ ok: true });
    expect(gate({ consent: 'transactional_only' })).toMatchObject({ reason: 'transactional_only' });
    expect(gate({ consent: 'none' })).toMatchObject({ reason: 'no_consent' });
    expect(gate({ class: 'order_required', consent: 'none' })).toEqual({ ok: true });
    expect(gate({ class: 'order_required', consent: 'never' })).toMatchObject({ reason: 'never' });
    expect(gate({ class: 'service', consent: 'transactional_only' })).toEqual({ ok: true });
  });

  it('needs a working number and respects the shop opt-out', () => {
    expect(gate({ number: null })).toMatchObject({ reason: 'no_number' });
    expect(gate({ number: { ...ok, deliverability: 'blocked' } })).toMatchObject({ reason: 'number_blocked' });
    expect(gate({ optedOutOfBrand: true })).toMatchObject({ reason: 'brand_opt_out' });
    expect(gate({ class: 'order_required', optedOutOfBrand: true })).toEqual({ ok: true });
  });

  it('shares the marketing gap and pause with email', () => {
    expect(gate({ lastMarketingAt: new Date(WED_NOON.getTime() - 2 * 86_400_000) })).toMatchObject({ reason: 'gap' });
    expect(gate({ settings: { ...settings, marketing_paused: true } })).toMatchObject({ reason: 'paused' });
  });

  it('waits for the quiet window and for Monday', () => {
    const late = gate({ now: new Date('2026-11-04T21:30:00Z') });
    expect(late).toMatchObject({ ok: false, reason: 'quiet_hours' });
    expect((late as { retryAt: Date }).retryAt.toISOString()).toBe('2026-11-05T09:00:00.000Z');
    const sunday = gate({ now: new Date('2026-11-08T12:00:00Z') });
    expect(sunday).toMatchObject({ ok: false, reason: 'sunday' });
    expect(gate({ class: 'service', now: new Date('2026-11-08T12:00:00Z') })).toEqual({ ok: true });
  });
});

describe('the sender', () => {
  const transport = () => ({ send: vi.fn<SmsTransport['send']>(async () => ({ sid: `SM${randomUUID().replace(/-/g, '')}` })) });

  it('refuses to run while SMS_SEND_MODE is unset', async () => {
    expect(await processSmsQueue({ mode: null })).toMatchObject({ refused: 'send_mode_unset' });
  });

  it('live: sends through Twilio as the shop, and counts towards the marketing gap', async () => {
    const t = await texter('all');
    const s = await queueSms(t.contact.id, 'marketing');
    const tr = transport();
    const r = await processSmsQueue({ now: WED_NOON, mode: 'live', transport: tr, ids: [s.id] });
    expect(r.sent).toBe(1);
    expect(tr.send).toHaveBeenCalledWith(expect.objectContaining({ to: t.number, body: 'CleverDeals Clothes Shop: New hoodies are in Reply STOP to opt out', sender: shop.smsSender }));
    const after = await row(s.id);
    expect(after).toMatchObject({ status: 'sent', address: t.number });
    expect(after.providerMessageId).toMatch(/^SM/);
    const [c] = await getDb().select().from(emailContacts).where(eq(emailContacts.id, t.contact.id));
    expect(c!.lastMarketingAt).not.toBeNull();
  });

  it('sandbox sends nothing; allowlist only to listed numbers', async () => {
    const t = await texter('all');
    const s = await queueSms(t.contact.id, 'service');
    const tr = transport();
    await processSmsQueue({ now: WED_NOON, mode: 'sandbox', transport: tr, ids: [s.id] });
    expect(tr.send).not.toHaveBeenCalled();
    expect((await row(s.id)).providerMessageId).toBe(`sandbox-${s.id}`);

    const u = await texter('all');
    const s2 = await queueSms(u.contact.id, 'order_required');
    vi.stubEnv('SMS_TEST_ALLOWLIST', '+447700900000');
    resetEnvForTests();
    await processSmsQueue({ now: WED_NOON, mode: 'allowlist', transport: tr, ids: [s2.id] });
    expect(await row(s2.id)).toMatchObject({ status: 'dropped', dropReason: 'not_in_allowlist' });
    vi.stubEnv('SMS_TEST_ALLOWLIST', u.number);
    resetEnvForTests();
    const s3 = await queueSms(u.contact.id, 'order_required');
    await processSmsQueue({ now: WED_NOON, mode: 'allowlist', transport: tr, ids: [s3.id] });
    expect((await row(s3.id)).status).toBe('sent');
  });

  it('drops without consent, waits out quiet hours', async () => {
    const none = await texter('none');
    const s = await queueSms(none.contact.id, 'marketing');
    await processSmsQueue({ now: WED_NOON, mode: 'live', transport: transport(), ids: [s.id] });
    expect(await row(s.id)).toMatchObject({ status: 'dropped', dropReason: 'sms_no_consent' });

    const t = await texter('all');
    const late = await queueSms(t.contact.id, 'service');
    await processSmsQueue({ now: new Date('2026-11-04T22:00:00Z'), mode: 'live', transport: transport(), ids: [late.id] });
    const after = await row(late.id);
    expect(after.status).toBe('queued');
    expect(after.notBefore.toISOString()).toBe('2026-11-05T09:00:00.000Z');
  });

  it('a STOP’d number is marked blocked; a Twilio outage is retried', async () => {
    const t = await texter('all');
    const s = await queueSms(t.contact.id, 'service');
    await processSmsQueue({ now: WED_NOON, mode: 'live', transport: { send: async () => { throw new TwilioError('unsubscribed', 400, 21610, false); } }, ids: [s.id] });
    expect(await row(s.id)).toMatchObject({ status: 'dropped', dropReason: 'sms_number_blocked' });
    const [addr] = await getDb().select().from(contactAddresses).where(and(eq(contactAddresses.channel, 'sms'), eq(contactAddresses.address, t.number)));
    expect(addr!.deliverability).toBe('blocked');

    const u = await texter('all');
    const s2 = await queueSms(u.contact.id, 'service');
    await processSmsQueue({ now: WED_NOON, mode: 'live', transport: { send: async () => { throw new TwilioError('busy', 503, null, true); } }, ids: [s2.id] });
    const after = await row(s2.id);
    expect(after.status).toBe('queued');
    expect(after.notBefore.getTime()).toBe(WED_NOON.getTime() + 60_000);
  });
});

describe('the Twilio webhook', () => {
  let app: FastifyInstance;
  const URL = 'https://api.example.com/api/webhooks/twilio';
  beforeAll(async () => {
    vi.stubEnv('TWILIO_AUTH_TOKEN', 'test-token');
    vi.stubEnv('TWILIO_WEBHOOK_URL', URL);
    resetEnvForTests();
    app = await buildApp();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  const post = (params: Record<string, string>, signature = twilioSignature(URL, params, 'test-token')) =>
    app.inject({ method: 'POST', url: '/api/webhooks/twilio', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature }, payload: new URLSearchParams(params).toString() });

  it('refuses a bad signature', async () => {
    expect((await post({ MessageSid: 'SMx', MessageStatus: 'delivered' }, 'nope')).statusCode).toBe(401);
  });

  it('records delivery once, and a dead number on failure', async () => {
    const t = await texter('all');
    const s = await queueSms(t.contact.id, 'service');
    await getDb().update(emailSends).set({ status: 'sent', providerMessageId: `SM${RUN}a`, address: t.number }).where(eq(emailSends.id, s.id));
    const res = await post({ MessageSid: `SM${RUN}a`, MessageStatus: 'delivered', To: t.number });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<Response>');
    await post({ MessageSid: `SM${RUN}a`, MessageStatus: 'delivered', To: t.number });
    expect((await row(s.id)).status).toBe('delivered');
    expect(await getDb().select().from(emailEvents).where(eq(emailEvents.sendId, s.id))).toHaveLength(1);

    const u = await texter('all');
    const f = await queueSms(u.contact.id, 'service');
    await getDb().update(emailSends).set({ status: 'sent', providerMessageId: `SM${RUN}b`, address: u.number }).where(eq(emailSends.id, f.id));
    await post({ MessageSid: `SM${RUN}b`, MessageStatus: 'undelivered', ErrorCode: '30006', To: u.number });
    expect((await row(f.id)).status).toBe('bounced');
    const [addr] = await getDb().select().from(contactAddresses).where(and(eq(contactAddresses.channel, 'sms'), eq(contactAddresses.address, u.number)));
    expect(addr!.deliverability).toBe('invalid');
  });

  it('STOP withdraws marketing consent and blocks the number; START unblocks only', async () => {
    const t = await texter('all');
    await post({ MessageSid: `SM${RUN}c`, From: t.number, To: '+447700900999', Body: 'STOP' });
    expect(await consent.getStatus(t.contact.id, 'sms')).toBe('transactional_only');
    const addr = async () => (await getDb().select().from(contactAddresses).where(and(eq(contactAddresses.channel, 'sms'), eq(contactAddresses.address, t.number))))[0]!;
    expect((await addr()).deliverability).toBe('blocked');
    await post({ MessageSid: `SM${RUN}d`, From: t.number, To: '+447700900999', Body: 'start' });
    expect((await addr()).deliverability).toBe('ok');
    expect(await consent.getStatus(t.contact.id, 'sms')).toBe('transactional_only');
  });

  it('a storefront records a ticked "Text me offers" box', async () => {
    const key = await makeApiKey(['storefront:write']);
    try {
      const email = uniqueEmail('textme');
      const phone = randomNumber();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/storefront/messaging/consent',
        headers: { authorization: `Bearer ${key.raw}` },
        payload: { email, channel: 'sms', phone, wording: 'Text me offers from CleverDeals shops at the number above.' },
      });
      expect(res.statusCode).toBe(200);
      const [c] = await getDb().select().from(emailContacts).where(eq(emailContacts.email, email));
      expect(c!.marketingStatus).toBe('transactional_only'); // email untouched
      expect(await consent.getStatus(c!.id, 'sms')).toBe('all');
      expect((await people.addresses(c!.id)).some((a) => a.channel === 'sms')).toBe(true);
      const bad = await app.inject({ method: 'POST', url: '/api/v1/storefront/messaging/consent', headers: { authorization: `Bearer ${key.raw}` }, payload: { email, channel: 'sms', phone: '12345678', wording: 'Text me offers please' } });
      expect(bad.statusCode).toBe(400);
    } finally {
      await key.remove();
    }
  });
});

describe('SMS campaigns', () => {
  const svc = new CampaignsService();

  it('reach people with SMS consent and a number, always wait for approval, and expand to texts', async () => {
    const yes = await texter('all');
    const no = await texter('transactional_only');
    const emailOnly = await makeContact({ initialStatus: 'all' });
    const c = await svc.create({ kind: 'manual', name: `SMS ${RUN}`, channel: 'sms', bodyText: 'Winter sale starts today', segment: { contact_ids: [yes.contact.id, no.contact.id, emailOnly.id] }, brandId: shop.id }, 'admin-user');
    made.campaigns.push(c.id);
    expect(c.channel).toBe('sms');
    const scheduled = await svc.schedule(c.id, { actor: 'admin-user', now: WED_NOON, scheduledAt: WED_NOON });
    expect(scheduled).toMatchObject({ status: 'pending_approval', audienceCount: 1 });
    await svc.approve(c.id, 'admin-user');
    await svc.expand(c.id, WED_NOON);
    const rows = await getDb().select().from(emailSends).where(eq(emailSends.campaignId, c.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: 'sms', contactId: yes.contact.id, address: yes.number, data: { text: 'Winter sale starts today' } });
  });

  it('need their text', async () => {
    const c = await svc.create({ kind: 'manual', name: `SMS empty ${RUN}`, channel: 'sms', segment: {} }, 'admin-user');
    made.campaigns.push(c.id);
    await expect(svc.schedule(c.id, { actor: 'admin-user' })).rejects.toThrow(/needs its text/);
  });
});
