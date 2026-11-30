/**
 * A contact's addresses and shops (docs/messaging/SPEC.md 4.2, 4.3).
 *
 *  - Addresses: one row per channel and address, normalised. An email
 *    address mirrors email_contacts.email; a phone number is E.164.
 *  - Shops: contact_brands records how a person is connected to each shop —
 *    first seen, the first way in, and whether (and how often) they bought.
 */
import { and, eq, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { contactAddresses, contactBrands } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { normaliseEmail } from '../email/lib/normalise.js';
import type { Executor } from '../email/lib/db.js';
import type { MessageChannel } from './channels.js';
import { MessagingConsentService } from './consent.service.js';
import { normalisePhone } from './phone.js';

export type BrandVia = 'order' | 'signup' | 'checkout' | 'back_in_stock' | 'basket' | 'import' | 'admin';

export type AddResult =
  | { status: 'added' | 'present'; address: string }
  | { status: 'invalid' }
  /** The address already belongs to another contact; left alone. */
  | { status: 'other_contact'; address: string };

export class MessagingContactsService {
  private consent = new MessagingConsentService();

  /** Add an address to a contact (idempotent). */
  async addAddress(contactId: string, channel: MessageChannel, raw: string, source: string, ex: Executor = getDb()): Promise<AddResult> {
    const address = channel === 'email' ? normaliseEmail(raw) : normalisePhone(raw);
    if (!address) return { status: 'invalid' };
    const inserted = await ex
      .insert(contactAddresses)
      .values({ companyId: getSingletonCompanyId(), contactId, channel, address, source })
      .onConflictDoNothing({ target: [contactAddresses.channel, contactAddresses.address] })
      .returning({ id: contactAddresses.id });
    if (inserted.length) {
      // Only one primary per contact and channel: the first one.
      const [{ n } = { n: 0 }] = await ex
        .select({ n: sql<number>`count(*)::int` })
        .from(contactAddresses)
        .where(and(eq(contactAddresses.contactId, contactId), eq(contactAddresses.channel, channel)));
      if (n > 1) await ex.update(contactAddresses).set({ isPrimary: false }).where(eq(contactAddresses.id, inserted[0]!.id));
      return { status: 'added', address };
    }
    const [owner] = await ex
      .select({ contactId: contactAddresses.contactId })
      .from(contactAddresses)
      .where(and(eq(contactAddresses.channel, channel), eq(contactAddresses.address, address)));
    return owner?.contactId === contactId ? { status: 'present', address } : { status: 'other_contact', address };
  }

  /** A phone number taken from somewhere other than a consent form — a
   *  delivery address, a customer record — stored for SMS with "no consent"
   *  (D5): usable for order texts once SMS is live, never for marketing. */
  async addPhoneWithoutConsent(contactId: string, raw: string | null | undefined, source: string, ex?: Executor): Promise<AddResult> {
    if (!raw) return { status: 'invalid' };
    const result = await this.addAddress(contactId, 'sms', raw, source, ex);
    if (result.status === 'added' || result.status === 'present') {
      await this.consent.ensureNoConsent(contactId, 'sms', source, ex);
    }
    return result;
  }

  async addresses(contactId: string, ex: Executor = getDb()) {
    return ex.select().from(contactAddresses).where(eq(contactAddresses.contactId, contactId));
  }

  // ---- Shops ----

  /** Record that a contact is connected to a shop (idempotent: the first way
   *  in and the first-seen time are kept). */
  async connect(contactId: string, brandId: string, via: BrandVia, at: Date = new Date(), ex: Executor = getDb()): Promise<void> {
    await ex
      .insert(contactBrands)
      .values({ companyId: getSingletonCompanyId(), contactId, brandId, via, firstSeenAt: at })
      .onConflictDoUpdate({
        target: [contactBrands.contactId, contactBrands.brandId],
        set: { firstSeenAt: sql`least(${contactBrands.firstSeenAt}, ${at})`, updatedAt: new Date() },
      });
  }

  /** Record an order from a shop. The caller makes sure each order is
   *  recorded once (AttributionService claims the order first). */
  async recordOrder(contactId: string, brandId: string, orderedAt: Date, ex: Executor = getDb()): Promise<void> {
    await ex
      .insert(contactBrands)
      .values({
        companyId: getSingletonCompanyId(),
        contactId,
        brandId,
        via: 'order',
        firstSeenAt: orderedAt,
        isCustomer: true,
        orderCount: 1,
        firstOrderAt: orderedAt,
        lastOrderAt: orderedAt,
      })
      .onConflictDoUpdate({
        target: [contactBrands.contactId, contactBrands.brandId],
        set: {
          isCustomer: true,
          orderCount: sql`${contactBrands.orderCount} + 1`,
          firstSeenAt: sql`least(${contactBrands.firstSeenAt}, ${orderedAt})`,
          firstOrderAt: sql`least(coalesce(${contactBrands.firstOrderAt}, ${orderedAt}), ${orderedAt})`,
          lastOrderAt: sql`greatest(coalesce(${contactBrands.lastOrderAt}, ${orderedAt}), ${orderedAt})`,
          updatedAt: new Date(),
        },
      });
  }

  async brands(contactId: string, ex: Executor = getDb()) {
    return ex.select().from(contactBrands).where(eq(contactBrands.contactId, contactId));
  }
}
