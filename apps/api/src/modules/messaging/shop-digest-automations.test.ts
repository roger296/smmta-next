/**
 * Phase 3 of docs/messaging/SPEC.md: the digest, automations and reports
 * per shop.
 *  - each shop with its digest on gets its own digest and roll-up, to the
 *    people connected to it, showing only the products it sells; the main
 *    shop also reaches people connected to no shop;
 *  - baskets, orders, back-in-stock requests and sign-ups send as their shop;
 *    replenishment only for shops that sell by material;
 *  - the report splits by shop and channel, crediting an order to its own shop.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray, like } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import {
  channels,
  contactBrands,
  customerOrders,
  customers,
  emailCampaigns,
  emailContacts,
  emailCarts,
  emailSends,
  messageBrands,
  productChannels,
  stockItems,
  stockNotifications,
  warehouses,
} from '../../db/schema/index.js';
import { segmentContacts } from '../email/services/audience.service.js';
import { abandonedCart, postPurchase, replenishment, welcome } from '../email/services/automations.service.js';
import { GateNotifyMeSender } from '../email/services/back-in-stock.service.js';
import { DigestService } from '../email/services/digest.service.js';
import { ReportsService } from '../email/services/reports.service.js';
import { getEmailSettings } from '../email/services/settings.service.js';
import { cleanupFixtures, makeContact, makeCustomer, makeOrder, makeProduct, uniqueEmail } from '../email/testing.js';
import { NotifyMeService } from '../storefront/notify-me.service.js';
import { brandForChannel, clearBrandCache, createBrand, shopAtStorefrontUrl, type Brand } from './brands.service.js';
import { MessagingContactsService } from './contacts.service.js';
import { offeredOn } from './shop-products.js';

const RUN = randomUUID().slice(0, 8);
const COMPANY = getSingletonCompanyId();
const DAY = 86_400_000;
const people = new MessagingContactsService();
const digest = new DigestService();
const made = { channels: [] as string[], products: [] as string[], warehouse: '' };
let main: Brand;
let togs: Brand;

async function makeShop(slug: string, extra: Partial<Parameters<typeof createBrand>[0]> = {}): Promise<Brand> {
  const [ch] = await getDb().insert(channels).values({ slug: `${slug}-${RUN}`, kind: 'STOREFRONT', displayName: `Test ${slug}` }).returning();
  made.channels.push(ch!.id);
  await createBrand({ channelId: ch!.id, displayName: `CleverDeals ${slug} ${RUN}`, fromEmail: 'sales@cleverdeals.net', baseUrl: `https://${slug}-${RUN}.example.com`, ...extra });
  clearBrandCache();
  return (await brandForChannel(ch!.id))!;
}

/** A product sold only on the given channels (none: everywhere). */
async function product(name: string, onlyOn: string[] = [], createdAt?: Date) {
  const p = await makeProduct(name, createdAt ? { createdAt } : {});
  made.products.push(p.id);
  if (onlyOn.length) await getDb().insert(productChannels).values(onlyOn.map((channelId) => ({ productId: p.id, channelId, isOffered: true })));
  return p;
}

beforeAll(async () => {
  // The main shop is the one at STOREFRONT_BASE_URL (seeded by migration
  // 0053); a test install without it makes its own.
  main = (await shopAtStorefrontUrl()) ?? (await makeShop('main', { baseUrl: 'https://filament.cleverdeals.net', digestEnabled: true, digestKind: 'materials' }));
  togs = await makeShop('togs', { digestEnabled: true, digestKind: 'categories' });
  const [w] = await getDb().insert(warehouses).values({ companyId: COMPANY, name: `Shop test WH ${RUN}` }).returning();
  made.warehouse = w!.id;
});

afterAll(async () => {
  const db = getDb();
  const brandIds = (await db.select({ id: messageBrands.id }).from(messageBrands).where(inArray(messageBrands.channelId, made.channels))).map((b) => b.id);
  const camps = (await db.select({ id: emailCampaigns.id }).from(emailCampaigns).where(like(emailCampaigns.utmCampaign, '%-2034-%'))).map((c) => c.id);
  if (camps.length) {
    await db.delete(emailSends).where(inArray(emailSends.campaignId, camps));
    await db.delete(emailCampaigns).where(inArray(emailCampaigns.id, camps));
  }
  if (made.products.length) {
    await db.delete(stockItems).where(inArray(stockItems.productId, made.products));
    await db.delete(stockNotifications).where(inArray(stockNotifications.productId, made.products));
    await db.delete(productChannels).where(inArray(productChannels.productId, made.products));
  }
  await db.delete(warehouses).where(eq(warehouses.id, made.warehouse));
  await db.update(customerOrders).set({ salesChannelId: null }).where(inArray(customerOrders.salesChannelId, made.channels));
  await db.delete(emailCarts).where(inArray(emailCarts.salesChannelId, made.channels));
  if (brandIds.length) {
    await db.delete(contactBrands).where(inArray(contactBrands.brandId, brandIds));
    await db.update(emailSends).set({ brandId: null }).where(inArray(emailSends.brandId, brandIds));
    await db.update(emailCampaigns).set({ brandId: null }).where(inArray(emailCampaigns.brandId, brandIds));
    await db.delete(messageBrands).where(inArray(messageBrands.id, brandIds));
  }
  await cleanupFixtures();
  await db.delete(channels).where(inArray(channels.id, made.channels));
  clearBrandCache();
});

describe('products a shop sells', () => {
  it('follows the storefront’s rule: a row for the shop, or no rows at all', async () => {
    const everywhere = await product(`Mug ${RUN}`);
    const clothesOnly = await product(`Hoodie ${RUN}`, [togs.channelId]);
    const mainOnly = await product(`PLA ${RUN}`, [main.channelId]);
    const ids = [everywhere.id, clothesOnly.id, mainOnly.id];
    expect([...(await offeredOn(ids, togs.channelId))].sort()).toEqual([everywhere.id, clothesOnly.id].sort());
    expect([...(await offeredOn(ids, null))].sort()).toEqual([...ids].sort());
  });
});

describe('the digest per shop', () => {
  const WED = new Date('2034-03-08T10:30:00Z');

  it('one digest per shop that has it on, each to its own people', async () => {
    const all = await digest.createWeeklyDigests(WED);
    const mine = all.filter((c) => c.brandId === main.id || c.brandId === togs.id);
    expect(mine.map((c) => c.brandId)).toEqual([main.id, togs.id]);
    const [mainDigest, togsDigest] = mine;
    expect(mainDigest!.utmCampaign).toBe('digest-2034-03-09');
    expect(togsDigest!.utmCampaign).toBe(`digest-2034-03-09-${togs.channelSlug}`);
    // Once a week.
    expect((await digest.createWeeklyDigests(WED)).map((c) => c.id)).toEqual(all.map((c) => c.id));

    const mainFan = await makeContact({ initialStatus: 'all' });
    const togsFan = await makeContact({ initialStatus: 'all' });
    const nobody = await makeContact({ initialStatus: 'all' });
    await people.connect(mainFan.id, main.id, 'signup');
    await people.connect(togsFan.id, togs.id, 'signup');
    const ids = [mainFan.id, togsFan.id, nobody.id];
    const reach = async (seg: Record<string, unknown>) => (await segmentContacts({ all: [{ contact_ids: ids }, seg] })).map((c) => c.id).sort();
    expect(await reach(mainDigest!.segment)).toEqual([mainFan.id, nobody.id].sort());
    expect(await reach(togsDigest!.segment)).toEqual([togsFan.id]);
  });

  it('shows only the products the shop sells', async () => {
    const now = new Date('2034-03-09T10:00:00Z');
    const yesterday = new Date(now.getTime() - DAY);
    const hoodie = await product(`Hoodie new ${RUN}`, [togs.channelId], yesterday);
    const pla = await product(`PLA new ${RUN}`, [main.channelId], yesterday);
    const contact = await makeContact({ initialStatus: 'all' });
    const shown = async (shop: Brand) => {
      const blocks = (await digest.buildFor([contact], now, undefined, shop)).get(contact.id)?.blocks ?? [];
      return blocks.flatMap((b) => ((b.props as { products?: Array<{ productId: string }> }).products ?? []).map((p) => p.productId));
    };
    const togsShows = await shown(togs);
    expect(togsShows).toContain(hoodie.id);
    expect(togsShows).not.toContain(pla.id);
    const mainShows = await shown(main);
    expect(mainShows).toContain(pla.id);
    expect(mainShows).not.toContain(hoodie.id);
  });

  it('a roll-up per shop for what it added', async () => {
    const now = new Date('2034-03-14T11:00:00Z');
    await product(`Tee ${RUN}`, [togs.channelId], new Date(now.getTime() - 3_600_000));
    const rollups = await digest.createNewProductRollups(now);
    const togsRollup = rollups.find((c) => c.brandId === togs.id);
    expect(togsRollup?.utmCampaign).toBe(`new-2034-03-14-${togs.channelSlug}`);
  });
});

describe('automations follow the shop', () => {
  it('a basket reminder goes as the basket’s shop', async () => {
    const settings = await getEmailSettings();
    const contact = await makeContact({ initialStatus: 'all' });
    const p = await product(`Basket hoodie ${RUN}`, [togs.channelId]);
    const updatedAt = new Date('2032-04-01T10:00:00Z');
    await getDb().insert(emailCarts).values({ companyId: COMPANY, externalCartId: `cart-${RUN}`, salesChannelId: togs.channelId, contactId: contact.id, lines: [{ productId: p.id, quantity: 1 }], updatedAt });
    const out = await abandonedCart.evaluate(new Date(updatedAt.getTime() + 61 * 60_000), settings);
    const mine = out.filter((c) => c.contactId === contact.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.brandId).toBe(togs.id);
  });

  it('a review request goes as the order’s shop, in plain wording for clothes', async () => {
    const settings = await getEmailSettings();
    const contact = await makeContact({ initialStatus: 'all' });
    const customer = await makeCustomer(contact.email);
    await getDb().update(customers).set({ contactId: contact.id }).where(eq(customers.id, customer.id));
    const p = await product(`Review hoodie ${RUN}`, [togs.channelId]);
    const shipped = new Date();
    shipped.setUTCDate(shipped.getUTCDate() - Number(settings.automations.post_purchase!.review_days) - 3);
    const o = await makeOrder(customer.id, [{ productId: p.id, quantity: 1 }]);
    await getDb().update(customerOrders).set({ salesChannelId: togs.channelId, shippedDate: shipped.toISOString().slice(0, 10) }).where(eq(customerOrders.id, o.id));
    const out = (await postPurchase.evaluate(new Date(), settings)).filter((c) => c.idempotencyKey === `post:${o.id}:review`);
    expect(out).toHaveLength(1);
    expect(out[0]!.brandId).toBe(togs.id);
    expect(JSON.stringify(out[0]!.data)).toContain('how you got on with your order');
  });

  it('replenishment only for shops that sell by material', async () => {
    const settings = await getEmailSettings();
    const contact = await makeContact({ initialStatus: 'all' });
    const customer = await makeCustomer(contact.email);
    await getDb().update(customers).set({ contactId: contact.id }).where(eq(customers.id, customer.id));
    const pla = await product(`Landu PLA Basic ${RUN} 1.75mm`);
    const orderDate = '2032-01-05';
    const life = (settings.replenishment_days['material:pla'] ?? settings.replenishment_days.default ?? 49) * 1;
    const at = new Date(Date.parse(`${orderDate}T09:00:00Z`) + Number(settings.automations.replenishment!.at_fraction) * life * DAY + 3_600_000);
    const fromMain = await makeOrder(customer.id, [{ productId: pla.id, quantity: 1 }], orderDate);
    await getDb().update(customerOrders).set({ salesChannelId: main.channelId }).where(eq(customerOrders.id, fromMain.id));
    const mine = async () => (await replenishment.evaluate(at, settings)).filter((c) => c.contactId === contact.id);
    expect((await mine()).map((c) => c.brandId)).toEqual([main.id]);
    await getDb().update(customerOrders).set({ salesChannelId: togs.channelId }).where(eq(customerOrders.id, fromMain.id));
    expect(await mine()).toHaveLength(0);
  });

  it('a welcome goes as the shop the person signed up at', async () => {
    const settings = await getEmailSettings();
    const contact = await makeContact({ initialStatus: 'all' });
    const now = new Date();
    await getDb().update(emailContacts).set({ consentSource: 'signup_form', consentAt: new Date(now.getTime() - 3_600_000), lastOrderAt: null }).where(eq(emailContacts.id, contact.id));
    await people.connect(contact.id, togs.id, 'signup');
    const out = (await welcome.evaluate(now, settings)).filter((c) => c.contactId === contact.id);
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((c) => c.brandId === togs.id)).toBe(true);
  });

  it('back in stock goes as the shop the request came from', async () => {
    const p = await product(`BIS hoodie ${RUN}`, [togs.channelId]);
    const email = uniqueEmail('shopbis');
    await new NotifyMeService().record(COMPANY, { productId: p.id, email, subscribeToNewsletter: false, salesChannelId: togs.channelId });
    await getDb().insert(stockItems).values({ companyId: COMPANY, productId: p.id, warehouseId: made.warehouse, status: 'IN_STOCK', quantity: 1 });
    await new NotifyMeService().fulfilForProduct(COMPANY, p.id, new GateNotifyMeSender());
    const [req] = await getDb().select().from(stockNotifications).where(eq(stockNotifications.email, email));
    const [send] = await getDb().select().from(emailSends).where(eq(emailSends.id, req!.emailSendId!));
    expect(send!.brandId).toBe(togs.id);
  });
});

describe('reports by shop and channel', () => {
  it('splits sends by shop and channel, and credits an order to its own shop', async () => {
    const contact = await makeContact({ initialStatus: 'all' });
    // Far from today, so the deliverability tests' 7-day counts never see it.
    const now = new Date('2040-06-01T10:00:00Z');
    const [s] = await getDb()
      .insert(emailSends)
      .values({ companyId: COMPANY, contactId: contact.id, brandId: main.id, class: 'marketing', kind: `report-${RUN}`, templateKey: 'manual', idempotencyKey: `rep:${RUN}`, status: 'sent', sentAt: now, queuedAt: now, notBefore: now })
      .returning();
    const customer = await makeCustomer(contact.email);
    const p = await product(`Report hoodie ${RUN}`);
    const o = await makeOrder(customer.id, [{ productId: p.id, quantity: 1, price: '30.00' }]);
    await getDb().update(customerOrders).set({ emailSendId: s!.id, salesChannelId: togs.channelId, orderTotal: '25.00' }).where(eq(customerOrders.id, o.id));
    const rows = await new ReportsService().shopReport(1, new Date(now.getTime() + 60_000), `report-${RUN}`);
    expect(rows.find((r) => r.brandId === main.id && r.channel === 'email')).toMatchObject({ sent: 1, orders: 0 });
    expect(rows.find((r) => r.brandId === togs.id && r.channel === 'email')).toMatchObject({ sent: 0, orders: 1, revenueExVat: 25 });
    await getDb().update(customerOrders).set({ emailSendId: null }).where(eq(customerOrders.id, o.id));
    await getDb().delete(emailSends).where(eq(emailSends.id, s!.id));
  });
});
