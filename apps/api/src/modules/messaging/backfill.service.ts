/**
 * One-off fill of the messaging tables from history (docs/messaging/SPEC.md
 * phase 1). Idempotent: shop links are recomputed from orders and written as
 * absolute values, so running it twice gives the same result.
 *
 *  1. Storefront orders with no recorded shop get one: the shop every
 *     product in the order is offered on (product_channels), else the
 *     fallback shop (`fallbackShop`, optionally only for orders before
 *     `fallbackUntil` — e.g. everything before a second shop opened).
 *  2. Back-in-stock requests, newsletter sign-ups and baskets with no
 *     recorded shop take the fallback shop under the same rule.
 *  3. contact_brands: each contact's orders per shop (count, first, last);
 *     sign-ups / back-in-stock / baskets as connections.
 *  4. Lists: each list's usual shop (`listShops`), and the contacts on a
 *     list with a usual shop are connected to it (via `import`).
 *  5. Phone numbers on customers' delivery addresses become SMS addresses
 *     with "no consent" (D5).
 *  6. Any contact without its email address row gets one (rows inserted
 *     outside ContactsService, e.g. bulk loads).
 */
import { and, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import {
  contactBrands,
  contactLists,
  customerDeliveryAddresses,
  customerOrders,
  customers,
  emailCarts,
  emailContacts,
  newsletterSubscribers,
  orderLines,
  productChannels,
  stockNotifications,
} from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { normaliseEmail } from '../email/lib/normalise.js';
import { brandBySlug, listBrands, type Brand } from './brands.service.js';
import { MessagingContactsService } from './contacts.service.js';

export interface MessagingBackfillOptions {
  /** Shop slug for history that can't be placed otherwise. */
  fallbackShop?: string;
  /** Only use the fallback for rows created before this time. */
  fallbackUntil?: Date;
  /** List name → shop slug, e.g. { Maki: 'filament-store' }. */
  listShops?: Record<string, string>;
  dryRun?: boolean;
}

export interface MessagingBackfillReport {
  shops: string[];
  ordersPlacedByProducts: number;
  ordersPlacedByFallback: number;
  ordersUnplaced: number;
  requestsPlaced: number;
  contactShopLinks: number;
  customersOfShops: number;
  listsWithShop: number;
  listContactsConnected: number;
  phonesAdded: number;
  phonesInvalid: number;
  phonesOnOtherContact: number;
  emailAddressesAdded: number;
  dryRun: boolean;
}

export class MessagingBackfillService {
  private db = getDb();
  private messaging = new MessagingContactsService();

  async run(opts: MessagingBackfillOptions = {}): Promise<MessagingBackfillReport> {
    const brands = await listBrands();
    const brandChannelIds = new Set(brands.map((b) => b.channelId));
    const fallback = opts.fallbackShop ? await brandBySlug(opts.fallbackShop) : undefined;
    if (opts.fallbackShop && !fallback) throw new Error(`no shop with the slug ${opts.fallbackShop}`);
    const until = opts.fallbackUntil;
    const report: MessagingBackfillReport = {
      shops: brands.map((b) => b.channelSlug),
      ordersPlacedByProducts: 0,
      ordersPlacedByFallback: 0,
      ordersUnplaced: 0,
      requestsPlaced: 0,
      contactShopLinks: 0,
      customersOfShops: 0,
      listsWithShop: 0,
      listContactsConnected: 0,
      phonesAdded: 0,
      phonesInvalid: 0,
      phonesOnOtherContact: 0,
      emailAddressesAdded: 0,
      dryRun: Boolean(opts.dryRun),
    };
    const usesFallback = (createdAt: Date) => Boolean(fallback) && (!until || createdAt < until);

    // 1. Orders.
    const unplaced = await this.db
      .select({ id: customerOrders.id, createdAt: customerOrders.createdAt })
      .from(customerOrders)
      .where(and(eq(customerOrders.sourceChannel, 'API'), isNull(customerOrders.salesChannelId), isNull(customerOrders.deletedAt)));
    for (const o of unplaced) {
      const offered = await this.db
        .selectDistinct({ productId: orderLines.productId, channelId: productChannels.channelId })
        .from(orderLines)
        .leftJoin(productChannels, and(eq(productChannels.productId, orderLines.productId), eq(productChannels.isOffered, true)))
        .where(eq(orderLines.orderId, o.id));
      const perProduct = new Map<string, Set<string>>();
      for (const r of offered) {
        const set = perProduct.get(r.productId) ?? new Set<string>();
        if (r.channelId && brandChannelIds.has(r.channelId)) set.add(r.channelId);
        perProduct.set(r.productId, set);
      }
      // The shops every product in the order is offered on.
      let common: Set<string> | null = null;
      for (const set of perProduct.values()) {
        const prev: Set<string> | null = common;
        common = prev ? new Set([...prev].filter((c: string) => set.has(c))) : new Set(set);
      }
      let channelId: string | null = common && common.size === 1 ? [...common][0]! : null;
      if (channelId) report.ordersPlacedByProducts++;
      else if (usesFallback(o.createdAt)) {
        channelId = fallback!.channelId;
        report.ordersPlacedByFallback++;
      } else report.ordersUnplaced++;
      if (channelId && !opts.dryRun) {
        await this.db.update(customerOrders).set({ salesChannelId: channelId }).where(eq(customerOrders.id, o.id));
      }
    }

    // 2. Requests, sign-ups and baskets with no shop.
    if (fallback) {
      const tables = [
        { t: stockNotifications, at: stockNotifications.createdAt },
        { t: newsletterSubscribers, at: newsletterSubscribers.subscribedAt },
        { t: emailCarts, at: emailCarts.createdAt },
      ] as const;
      for (const { t, at } of tables) {
        const where = and(isNull(t.salesChannelId), until ? lt(at, until) : undefined);
        if (opts.dryRun) {
          const [{ n } = { n: 0 }] = await this.db.select({ n: sql<number>`count(*)::int` }).from(t).where(where);
          report.requestsPlaced += n;
        } else {
          const rows = await this.db.update(t).set({ salesChannelId: fallback.channelId }).where(where).returning({ id: t.id });
          report.requestsPlaced += rows.length;
        }
      }
    }
    if (opts.dryRun) return report;

    // 3. contact_brands from orders (absolute values).
    const orderLinks = await this.db
      .select({
        contactId: customers.contactId,
        channelId: customerOrders.salesChannelId,
        n: sql<number>`count(*)::int`,
        first: sql<Date>`min(${customerOrders.createdAt})`,
        last: sql<Date>`max(${customerOrders.createdAt})`,
      })
      .from(customerOrders)
      .innerJoin(customers, eq(customers.id, customerOrders.customerId))
      .where(and(isNotNull(customers.contactId), isNotNull(customerOrders.salesChannelId), isNull(customerOrders.deletedAt)))
      .groupBy(customers.contactId, customerOrders.salesChannelId);
    const byChannel = new Map(brands.map((b) => [b.channelId, b] as const));
    for (const l of orderLinks) {
      const brand = byChannel.get(l.channelId!);
      if (!brand) continue;
      const first = new Date(l.first);
      const last = new Date(l.last);
      await this.db
        .insert(contactBrands)
        .values({
          companyId: getSingletonCompanyId(),
          contactId: l.contactId!,
          brandId: brand.id,
          via: 'order',
          firstSeenAt: first,
          isCustomer: true,
          orderCount: l.n,
          firstOrderAt: first,
          lastOrderAt: last,
        })
        .onConflictDoUpdate({
          target: [contactBrands.contactId, contactBrands.brandId],
          set: {
            isCustomer: true,
            orderCount: l.n,
            firstOrderAt: first,
            lastOrderAt: last,
            firstSeenAt: sql`least(${contactBrands.firstSeenAt}, ${first})`,
            updatedAt: new Date(),
          },
        });
      report.customersOfShops++;
    }
    // Sign-ups, back-in-stock requests and baskets as connections.
    const connect = async (email: string | null, contactId: string | null, channelId: string | null, via: 'signup' | 'back_in_stock' | 'basket', at: Date) => {
      const brand = channelId ? byChannel.get(channelId) : undefined;
      if (!brand) return;
      let id = contactId;
      if (!id && email) {
        const [c] = await this.db.select({ id: emailContacts.id }).from(emailContacts).where(eq(emailContacts.email, normaliseEmail(email)));
        id = c?.id ?? null;
      }
      if (!id) return;
      await this.messaging.connect(id, brand.id, via, at);
      report.contactShopLinks++;
    };
    for (const r of await this.db.select().from(stockNotifications).where(isNotNull(stockNotifications.salesChannelId))) {
      await connect(r.email, r.contactId ?? null, r.salesChannelId, 'back_in_stock', r.createdAt);
    }
    for (const r of await this.db.select().from(newsletterSubscribers).where(isNotNull(newsletterSubscribers.salesChannelId))) {
      await connect(r.email, null, r.salesChannelId, 'signup', r.subscribedAt ?? new Date());
    }
    for (const r of await this.db.select().from(emailCarts).where(isNotNull(emailCarts.salesChannelId))) {
      await connect(null, r.contactId, r.salesChannelId, 'basket', r.createdAt);
    }

    // 4. Lists.
    for (const [name, slug] of Object.entries(opts.listShops ?? {})) {
      const brand: Brand | undefined = await brandBySlug(slug);
      if (!brand) throw new Error(`list ${name}: no shop with the slug ${slug}`);
      await this.db
        .insert(contactLists)
        .values({ companyId: getSingletonCompanyId(), name, defaultBrandId: brand.id })
        .onConflictDoUpdate({ target: contactLists.name, set: { defaultBrandId: brand.id } });
      report.listsWithShop++;
    }
    const lists = await this.db.select().from(contactLists).where(isNotNull(contactLists.defaultBrandId));
    for (const list of lists) {
      const members = await this.db
        .select({ id: emailContacts.id, createdAt: emailContacts.createdAt })
        .from(emailContacts)
        .where(sql`${emailContacts.lists} @> ARRAY[${list.name}]::text[]`);
      for (const m of members) {
        await this.messaging.connect(m.id, list.defaultBrandId!, 'import', m.createdAt);
        report.listContactsConnected++;
      }
    }

    // 5. Phone numbers from delivery addresses, flagged "no consent".
    const phones = await this.db
      .select({ contactId: customers.contactId, phone: customerDeliveryAddresses.phone })
      .from(customerDeliveryAddresses)
      .innerJoin(customers, eq(customers.id, customerDeliveryAddresses.customerId))
      .where(and(isNotNull(customers.contactId), isNotNull(customerDeliveryAddresses.phone)));
    for (const p of phones) {
      const r = await this.messaging.addPhoneWithoutConsent(p.contactId!, p.phone, 'customer_record');
      if (r.status === 'added') report.phonesAdded++;
      else if (r.status === 'invalid') report.phonesInvalid++;
      else if (r.status === 'other_contact') report.phonesOnOtherContact++;
    }

    // 6. Email address rows for contacts that have none.
    const added = await this.db.execute(sql`
      insert into contact_addresses (company_id, contact_id, channel, address, source)
      select c.company_id, c.id, 'email', c.email, 'backfill'
      from email_contacts c
      where not exists (select 1 from contact_addresses a where a.contact_id = c.id and a.channel = 'email')
      on conflict (channel, address) do nothing`);
    report.emailAddressesAdded = added.rowCount ?? 0;
    return report;
  }
}

/** The contacts on a shop's lists, for the admin's list page. */
export async function listCounts(): Promise<Array<{ name: string; contacts: number; defaultBrandId: string | null }>> {
  const db = getDb();
  const rows = await db.select().from(contactLists);
  const out = [];
  for (const l of rows) {
    const [{ n } = { n: 0 }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(emailContacts)
      .where(sql`${emailContacts.lists} @> ARRAY[${l.name}]::text[]`);
    out.push({ name: l.name, contacts: n, defaultBrandId: l.defaultBrandId });
  }
  return out;
}

