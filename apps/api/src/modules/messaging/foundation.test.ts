/**
 * Messaging foundation (docs/messaging/SPEC.md phase 1): phone numbers,
 * consent per channel and its guards, addresses, shops and how people are
 * connected to them, the gate's per-shop opt-out, per-channel send modes,
 * the shop recorded on orders and sign-ups, and the history backfill.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { getDb } from '../../config/database.js';
import { resetEnvForTests } from '../../config/env.js';
import {
  apiKeys,
  channels,
  contactBrandOptouts,
  contactBrands,
  contactChannelConsent,
  contactConsentEvents,
  contactLists,
  customerDeliveryAddresses,
  customerOrders,
  customers,
  emailCarts,
  emailContacts,
  emailSends,
  messageBrands,
  newsletterSubscribers,
  productChannels,
  stockNotifications,
} from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { canSend } from '../email/lib/gate.js';
import { defaultSettings } from '../email/lib/settings-defaults.js';
import { AttributionService } from '../email/services/attribution.service.js';
import { processQueue } from '../email/services/sender.service.js';
import { SendsService } from '../email/services/sends.service.js';
import { cleanupFixtures, makeContact, makeCustomer, makeOrder, makeProduct, uniqueEmail } from '../email/testing.js';
import { MessagingBackfillService } from './backfill.service.js';
import { brandForChannel, clearBrandCache, createBrand, defaultBrand, type Brand } from './brands.service.js';
import { channelModes, sendModeFor } from './channels.js';
import { MessagingConsentService } from './consent.service.js';
import { MessagingContactsService } from './contacts.service.js';
import { isUkMobile, maskPhone, normalisePhone } from './phone.js';

const RUN = randomUUID().slice(0, 8);
const COMPANY = getSingletonCompanyId();
const consent = new MessagingConsentService();
const people = new MessagingContactsService();
const made = { channels: [] as string[], deliveryAddresses: [] as string[], keys: [] as string[] };

async function makeShop(slug: string, displayName = `Test ${slug}`): Promise<Brand> {
  const [ch] = await getDb()
    .insert(channels)
    .values({ slug: `${slug}-${RUN}`, kind: 'STOREFRONT', displayName })
    .returning();
  made.channels.push(ch!.id);
  await createBrand({ channelId: ch!.id, displayName, fromEmail: 'sales@example.com', baseUrl: `https://${slug}-${RUN}.example.com/` });
  clearBrandCache();
  return (await brandForChannel(ch!.id))!;
}

afterAll(async () => {
  const db = getDb();
  const brandIds = (await db.select({ id: messageBrands.id }).from(messageBrands).where(inArray(messageBrands.channelId, made.channels.length ? made.channels : [randomUUID()]))).map((b) => b.id);
  if (brandIds.length) {
    await db.delete(contactBrands).where(inArray(contactBrands.brandId, brandIds));
    await db.delete(contactBrandOptouts).where(inArray(contactBrandOptouts.brandId, brandIds));
    await db.update(contactLists).set({ defaultBrandId: null }).where(inArray(contactLists.defaultBrandId, brandIds));
    await db.update(emailSends).set({ brandId: null }).where(inArray(emailSends.brandId, brandIds));
    await db.delete(messageBrands).where(inArray(messageBrands.id, brandIds));
  }
  if (made.keys.length) await db.delete(apiKeys).where(inArray(apiKeys.id, made.keys));
  if (made.channels.length) {
    await db.update(customerOrders).set({ salesChannelId: null }).where(inArray(customerOrders.salesChannelId, made.channels));
    // The backfill test places every unplaced sign-up, request and basket —
    // other test files' rows too — on its fallback shop.
    await db.update(newsletterSubscribers).set({ salesChannelId: null }).where(inArray(newsletterSubscribers.salesChannelId, made.channels));
    await db.update(stockNotifications).set({ salesChannelId: null }).where(inArray(stockNotifications.salesChannelId, made.channels));
    await db.update(emailCarts).set({ salesChannelId: null }).where(inArray(emailCarts.salesChannelId, made.channels));
    await db.delete(productChannels).where(inArray(productChannels.channelId, made.channels));
  }
  if (made.deliveryAddresses.length) {
    await db.update(customerOrders).set({ deliveryAddressId: null }).where(inArray(customerOrders.deliveryAddressId, made.deliveryAddresses));
    await db.delete(customerDeliveryAddresses).where(inArray(customerDeliveryAddresses.id, made.deliveryAddresses));
  }
  await cleanupFixtures();
  if (made.channels.length) await db.delete(channels).where(inArray(channels.id, made.channels));
  clearBrandCache();
});

describe('phone numbers', () => {
  it('normalises UK numbers written every way to E.164', () => {
    for (const raw of ['07700 900123', '07700-900-123', '+44 7700 900123', '0044 7700 900123', '+44 (0)7700 900123', '447700900123', '7700900123', '07700 900123 ext 4']) {
      expect(normalisePhone(raw), raw).toBe('+447700900123');
    }
    expect(normalisePhone('020 7946 0018')).toBe('+442079460018');
    expect(normalisePhone('+1 415 555 2671')).toBe('+14155552671');
  });
  it('refuses what cannot be a number', () => {
    for (const raw of ['', null, 'n/a', '12345', '0770090012', '+44 7700 9001234567', 'call me']) expect(normalisePhone(raw as string), String(raw)).toBeNull();
  });
  it('tells a UK mobile from a landline, and masks', () => {
    expect(isUkMobile('+447700900123')).toBe(true);
    expect(isUkMobile('+442079460018')).toBe(false);
    expect(maskPhone('+447700900123')).toBe('+44•••••••123');
  });
});

describe('consent per channel', () => {
  it('starts at none, moves only by the rules, and logs every change', async () => {
    const c = await makeContact();
    expect(await consent.getAll(c.id)).toEqual({ email: 'transactional_only', sms: 'none', whatsapp: 'none' });

    // An import never upgrades; a form does.
    await expect(consent.setStatus(c.id, 'sms', 'all', { source: 'import', actor: 'system' })).rejects.toMatchObject({ code: 'forbidden' });
    await consent.setStatus(c.id, 'sms', 'all', { source: 'signup_form', actor: 'person', evidence: { wording: 'Text me offers' } });
    expect(await consent.getStatus(c.id, 'sms')).toBe('all');
    // WhatsApp is separate: still none.
    expect(await consent.getStatus(c.id, 'whatsapp')).toBe('none');

    // `never` needs an admin, a reason and confirm.
    await expect(consent.setStatus(c.id, 'sms', 'never', { source: 'signup_form', actor: 'person' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(consent.setStatus(c.id, 'sms', 'never', { source: 'admin_ui', actor: 'u' })).rejects.toMatchObject({ code: 'reason_required' });
    await consent.setStatus(c.id, 'sms', 'never', { source: 'admin_ui', actor: 'u', reason: 'asked by phone', confirm: true });
    // A downgrade from all is always allowed (STOP); same status is no event.
    const again = await consent.setStatus(c.id, 'sms', 'never', { source: 'admin_ui', actor: 'u', reason: 'x', confirm: true });
    expect(again.changed).toBe(false);

    const events = await getDb().select().from(contactConsentEvents).where(eq(contactConsentEvents.contactId, c.id));
    expect(events.map((e) => `${e.channel}:${e.fromStatus ?? '-'}>${e.toStatus}`)).toEqual(['sms:->all', 'sms:all>never']);

    // Email still goes through its own service and has no "none".
    await expect(consent.setStatus(c.id, 'email', 'none', { source: 'admin_ui', actor: 'u' })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('refuses a consent row written without its event, and keeps the log append-only', async () => {
    const c = await makeContact();
    await expect(
      getDb().insert(contactChannelConsent).values({ companyId: COMPANY, contactId: c.id, channel: 'whatsapp', status: 'all', source: 'sneaky' }),
    ).rejects.toThrow();
    await consent.setStatus(c.id, 'whatsapp', 'all', { source: 'signup_form', actor: 'person' });
    await expect(
      getDb().update(contactChannelConsent).set({ status: 'transactional_only' }).where(eq(contactChannelConsent.contactId, c.id)),
    ).rejects.toThrow();
    await expect(getDb().delete(contactConsentEvents).where(eq(contactConsentEvents.contactId, c.id))).rejects.toThrow(/append-only/);
    await expect(getDb().update(contactConsentEvents).set({ reason: 'x' }).where(eq(contactConsentEvents.contactId, c.id))).rejects.toThrow(/append-only/);
  });
});

describe('addresses', () => {
  it('keeps a phone number from an order flagged "no consent", once, and never takes another person\'s number', async () => {
    const a = await makeContact();
    const b = await makeContact();
    const phone = `07700 9${String(Date.now()).slice(-5)}`;
    expect(await people.addPhoneWithoutConsent(a.id, phone, 'order_delivery_address')).toMatchObject({ status: 'added' });
    expect(await people.addPhoneWithoutConsent(a.id, phone, 'order_delivery_address')).toMatchObject({ status: 'present' });
    expect(await people.addPhoneWithoutConsent(b.id, phone, 'order_delivery_address')).toMatchObject({ status: 'other_contact' });
    expect(await people.addPhoneWithoutConsent(a.id, 'not a number', 'order_delivery_address')).toEqual({ status: 'invalid' });
    expect(await consent.getStatus(a.id, 'sms')).toBe('none');
    const [row] = await getDb().select().from(contactChannelConsent).where(and(eq(contactChannelConsent.contactId, a.id), eq(contactChannelConsent.channel, 'sms')));
    expect(row).toMatchObject({ status: 'none', source: 'order_delivery_address' });
    // It doesn't overwrite consent given later.
    await consent.setStatus(a.id, 'sms', 'all', { source: 'checkout', actor: 'person' });
    await people.addPhoneWithoutConsent(a.id, phone, 'order_delivery_address');
    expect(await consent.getStatus(a.id, 'sms')).toBe('all');
  });

  it('gives every new contact its email address row', async () => {
    const c = await makeContact();
    const rows = await people.addresses(c.id);
    expect(rows).toEqual([expect.objectContaining({ channel: 'email', address: c.email, isPrimary: true })]);
  });
});

describe('shops', () => {
  let filament: Brand;
  let clothes: Brand;
  beforeAll(async () => {
    filament = await makeShop('fil', 'CleverDeals Filament Shop');
    clothes = await makeShop('clo', 'CleverDeals Clothes Shop');
  });

  it('finds a shop by its sales channel, and a default', async () => {
    expect((await brandForChannel(filament.channelId))!.displayName).toBe('CleverDeals Filament Shop');
    expect(filament.baseUrl.endsWith('/')).toBe(false);
    expect(await defaultBrand()).toBeDefined();
  });

  it('records connections and orders per shop without double counting', async () => {
    const c = await makeContact();
    await people.connect(c.id, clothes.id, 'signup', new Date('2026-05-01'));
    await people.connect(c.id, clothes.id, 'basket', new Date('2026-06-01'));
    await people.recordOrder(c.id, filament.id, new Date('2026-07-01'));
    await people.recordOrder(c.id, filament.id, new Date('2026-03-01'));
    const rows = await people.brands(c.id);
    const byBrand = Object.fromEntries(rows.map((r) => [r.brandId, r]));
    expect(byBrand[clothes.id]).toMatchObject({ via: 'signup', isCustomer: false, orderCount: 0 });
    expect(byBrand[clothes.id]!.firstSeenAt.toISOString()).toBe('2026-05-01T00:00:00.000Z');
    expect(byBrand[filament.id]).toMatchObject({ via: 'order', isCustomer: true, orderCount: 2 });
    expect(byBrand[filament.id]!.firstOrderAt!.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(byBrand[filament.id]!.lastOrderAt!.toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });

  it("an order records its shop's customer and the delivery phone (no consent)", async () => {
    const email = uniqueEmail('order');
    const customer = await makeCustomer(email);
    const product = await makeProduct(`Shop product ${RUN}`);
    const order = await makeOrder(customer.id, [{ productId: product.id, quantity: 1 }]);
    const phone = `07700 8${String(Date.now()).slice(-5)}`;
    const [addr] = await getDb()
      .insert(customerDeliveryAddresses)
      .values({ customerId: customer.id, line1: '1 High St', city: 'Leeds', postCode: 'LS1 1AA', phone })
      .returning();
    made.deliveryAddresses.push(addr!.id);
    await getDb().update(customerOrders).set({ salesChannelId: clothes.channelId, deliveryAddressId: addr!.id }).where(eq(customerOrders.id, order.id));

    const r = await new AttributionService().processOrder(order.id);
    expect(r.status).toBe('processed');
    const [contact] = await getDb().select().from(emailContacts).where(eq(emailContacts.email, email));
    const links = await people.brands(contact!.id);
    expect(links).toEqual([expect.objectContaining({ brandId: clothes.id, isCustomer: true, orderCount: 1 })]);
    const addresses = await people.addresses(contact!.id);
    expect(addresses.map((a) => `${a.channel}:${a.address}`).sort()).toEqual([`email:${email}`, `sms:${normalisePhone(phone)}`]);
    expect(await consent.getStatus(contact!.id, 'sms')).toBe('none');
    // Processing again counts nothing twice.
    expect((await new AttributionService().processOrder(order.id)).status).toBe('already_processed');
    expect((await people.brands(contact!.id))[0]!.orderCount).toBe(1);
  });

  it('per-shop opt-out holds back that shop\'s marketing and service, nothing else', async () => {
    const c = await makeContact({ initialStatus: 'all' });
    await consent.setOptOut(c.id, clothes.id, 'email', true, 'preferences_page');
    expect(await consent.isOptedOut(c.id, clothes.id, 'email')).toBe(true);
    expect(await consent.isOptedOut(c.id, filament.id, 'email')).toBe(false);
    expect(await consent.isOptedOut(c.id, clothes.id, 'sms')).toBe(false);

    const fresh = (await getDb().select().from(emailContacts).where(eq(emailContacts.id, c.id)))[0]!;
    const base = { kind: 'manual', now: new Date('2026-11-05T10:00:00Z'), settings: defaultSettings(), optedOutOfBrand: true };
    expect(canSend(fresh, { ...base, class: 'marketing' })).toEqual({ ok: false, reason: 'brand_opt_out' });
    expect(canSend(fresh, { ...base, class: 'service' })).toEqual({ ok: false, reason: 'brand_opt_out' });
    expect(canSend(fresh, { ...base, class: 'requested_service' })).toEqual({ ok: true });
    expect(canSend(fresh, { ...base, class: 'order_required' })).toEqual({ ok: true });

    // Through the queue: a clothes marketing send is dropped, a filament one isn't.
    const sends = new SendsService();
    const a = await sends.enqueue({ contactId: c.id, class: 'marketing', kind: 'manual', templateKey: 'manual', idempotencyKey: `optout:${c.id}:clo`, brandId: clothes.id, now: base.now });
    const b = await sends.enqueue({ contactId: c.id, class: 'marketing', kind: 'manual', templateKey: 'manual', idempotencyKey: `optout:${c.id}:fil`, brandId: filament.id, now: base.now });
    expect(a.send).toMatchObject({ status: 'dropped', dropReason: 'brand_opt_out', brandId: clothes.id });
    expect(b.send).toMatchObject({ status: 'queued', brandId: filament.id });

    await consent.setOptOut(c.id, clothes.id, 'email', false, 'preferences_page');
    expect(await consent.isOptedOut(c.id, clothes.id, 'email')).toBe(false);
  });

  it('the email sender leaves sends on other channels alone', async () => {
    const c = await makeContact({ initialStatus: 'all' });
    await getDb().update(emailSends).set({ status: 'dropped', dropReason: 'test_isolation' }).where(eq(emailSends.status, 'queued'));
    const [sms] = await getDb()
      .insert(emailSends)
      .values({ companyId: COMPANY, contactId: c.id, channel: 'sms', class: 'order_required', kind: 'test', templateKey: 'manual', idempotencyKey: `sms:${c.id}`, notBefore: new Date('2020-01-01') })
      .returning();
    const transport = { send: vi.fn(async () => ({ messageId: 'x' })) };
    await processQueue({ now: new Date('2026-11-05T10:00:00Z'), mode: 'sandbox', transport });
    expect(transport.send).not.toHaveBeenCalled();
    const [after] = await getDb().select().from(emailSends).where(eq(emailSends.id, sms!.id));
    expect(after!.status).toBe('queued');
    await getDb().update(emailSends).set({ status: 'dropped', dropReason: 'test_isolation' }).where(eq(emailSends.id, sms!.id));
  });

  it('records the shop of a sign-up from the storefront key', async () => {
    const { buildApp } = await import('../../app.js');
    const { generateApiKey, hashSecret } = await import('../../shared/auth/api-key.js');
    const k = generateApiKey();
    const [key] = await getDb()
      .insert(apiKeys)
      .values({ companyId: COMPANY, name: `msg-test-${k.prefix}`, keyHash: await hashSecret(k.secret), prefix: k.prefix, scopes: ['storefront:write'], channelId: clothes.channelId })
      .returning();
    made.keys.push(key!.id);
    const app: FastifyInstance = await buildApp();
    await app.ready();
    const email = uniqueEmail('signup');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/storefront/email/subscribe',
      headers: { authorization: `Bearer ${k.raw}`, 'content-type': 'application/json' },
      payload: { email, wording: 'Email me offers from CleverDeals shops' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
    const [contact] = await getDb().select().from(emailContacts).where(eq(emailContacts.email, email));
    expect(await people.brands(contact!.id)).toEqual([expect.objectContaining({ brandId: clothes.id, via: 'signup', isCustomer: false })]);
  });

  it('backfills history: orders placed by their products or the fallback, lists, phones', async () => {
    const svc = new MessagingBackfillService();
    const clothesProduct = await makeProduct(`Hoodie ${RUN}`);
    await getDb().insert(productChannels).values({ productId: clothesProduct.id, channelId: clothes.channelId });
    const filamentProduct = await makeProduct(`PLA ${RUN}`);
    const email = uniqueEmail('hist');
    const customer = await makeCustomer(email);
    const contact = await makeContact({ email });
    await getDb().update(customers).set({ contactId: contact.id }).where(eq(customers.id, customer.id));
    const byProduct = await makeOrder(customer.id, [{ productId: clothesProduct.id, quantity: 1 }]);
    const byFallback = await makeOrder(customer.id, [{ productId: filamentProduct.id, quantity: 1 }]);
    await getDb().update(customerOrders).set({ sourceChannel: 'API' }).where(inArray(customerOrders.id, [byProduct.id, byFallback.id]));
    const listName = `Maki ${RUN}`;
    const member = await makeContact();
    await getDb().update(emailContacts).set({ lists: [listName] }).where(eq(emailContacts.id, member.id));

    const dry = await svc.run({ fallbackShop: filament.channelSlug, dryRun: true });
    expect(dry.ordersPlacedByProducts).toBeGreaterThanOrEqual(1);
    const [stillNull] = await getDb().select().from(customerOrders).where(eq(customerOrders.id, byProduct.id));
    expect(stillNull!.salesChannelId).toBeNull();

    const report = await svc.run({ fallbackShop: filament.channelSlug, listShops: { [listName]: filament.channelSlug } });
    const placed = await getDb().select({ id: customerOrders.id, ch: customerOrders.salesChannelId }).from(customerOrders).where(inArray(customerOrders.id, [byProduct.id, byFallback.id]));
    expect(Object.fromEntries(placed.map((p) => [p.id, p.ch]))).toEqual({ [byProduct.id]: clothes.channelId, [byFallback.id]: filament.channelId });
    expect(report.listsWithShop).toBe(1);
    const links = Object.fromEntries((await people.brands(contact.id)).map((l) => [l.brandId, l.orderCount]));
    expect(links).toEqual({ [clothes.id]: 1, [filament.id]: 1 });
    expect((await people.brands(member.id)).map((l) => `${l.brandId}:${l.via}`)).toEqual([`${filament.id}:import`]);

    // Idempotent: absolute counts, nothing doubled.
    await svc.run({ fallbackShop: filament.channelSlug, listShops: { [listName]: filament.channelSlug } });
    const again = Object.fromEntries((await people.brands(contact.id)).map((l) => [l.brandId, l.orderCount]));
    expect(again).toEqual({ [clothes.id]: 1, [filament.id]: 1 });
    await getDb().delete(contactLists).where(eq(contactLists.name, listName));
  });
});

describe('send modes per channel', () => {
  it('reads each channel\'s switch on its own; unset is off', () => {
    vi.stubEnv('SMS_SEND_MODE', 'allowlist');
    vi.stubEnv('WHATSAPP_SEND_MODE', '');
    resetEnvForTests();
    try {
      expect(sendModeFor('sms')).toBe('allowlist');
      expect(channelModes().whatsapp).toBe('off');
    } finally {
      vi.unstubAllEnvs();
      resetEnvForTests();
    }
    expect(sendModeFor('sms')).toBeNull();
  });
});

describe('email address rows', () => {
  it('every contact has one after the backfill, however it was inserted', async () => {
    const [bulk] = await getDb().insert(emailContacts).values({ companyId: COMPANY, email: uniqueEmail('bulk'), consentSource: 'test' }).returning();
    await new MessagingBackfillService().run();
    const [{ missing } = { missing: 0 }] = (
      await getDb().execute(sql`select count(*)::int as missing from email_contacts c where not exists (select 1 from contact_addresses a where a.contact_id = c.id and a.channel = 'email')`)
    ).rows as Array<{ missing: number }>;
    expect(missing).toBe(0);
    expect((await people.addresses(bulk!.id)).map((a) => a.channel)).toEqual(['email']);
  });
});

