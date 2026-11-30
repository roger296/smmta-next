/**
 * Consent per channel and per-shop opt-outs (docs/messaging/SPEC.md 4.4).
 *
 *  - Email consent is email_contacts.marketing_status, changed only through
 *    ContactsService.setMarketingStatus — this service delegates to it.
 *  - SMS and WhatsApp consent live in contact_channel_consent and change only
 *    here: the contact_consent_events row is written first, in the same
 *    transaction, and a trigger refuses any status without its event.
 *  - The rules match email's: only an admin sets or lifts `never`; an
 *    upgrade needs the person (a form) or an admin with a reason; an import
 *    never upgrades; a downgrade is always allowed.
 */
import { and, eq } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import {
  contactBrandOptouts,
  contactChannelConsent,
  contactConsentEvents,
  emailContacts,
  type MessageConsentStatus,
} from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import {
  ConsentTransitionError,
  ContactsService,
  IMPORT_SOURCES,
  OPERATOR_SOURCES,
  PERSON_FORM_SOURCES,
  type StatusChange,
} from '../email/services/contacts.service.js';
import type { Executor } from '../email/lib/db.js';
import type { MessageChannel } from './channels.js';

/** Order of consent, lowest first; `none` sits between never and
 *  transactional-only (nothing given, nothing refused). */
const RANK: Record<MessageConsentStatus, number> = { never: 0, none: 1, transactional_only: 2, all: 3 };

/** Sources that may record a number with no consent (D5). */
export const NO_CONSENT_SOURCES = ['order_delivery_address', 'customer_record', 'import', 'admin_ui', 'mcp'] as const;

export function checkChannelTransition(from: MessageConsentStatus, to: MessageConsentStatus, change: StatusChange): void {
  if (from === to) return;
  const operator = (OPERATOR_SOURCES as readonly string[]).includes(change.source);
  const personForm = (PERSON_FORM_SOURCES as readonly string[]).includes(change.source) || change.source === 'sms_keyword' || change.source === 'whatsapp_keyword';
  const imported = (IMPORT_SOURCES as readonly string[]).includes(change.source) || change.source === 'import';

  if (to === 'never' || from === 'never') {
    if (!operator) {
      throw new ConsentTransitionError(from === 'never' ? 'only an admin can lift "never"' : 'only an admin can set "never"', 'forbidden');
    }
    if (!change.reason?.trim()) throw new ConsentTransitionError('a reason is required', 'reason_required');
    if (!change.confirm) throw new ConsentTransitionError('confirm: true is required', 'confirm_required');
    return;
  }
  if (RANK[to] > RANK[from]) {
    if (imported) throw new ConsentTransitionError('an import never upgrades consent', 'forbidden');
    if (personForm) return;
    if (operator) {
      if (!change.reason?.trim()) throw new ConsentTransitionError('a reason is required', 'reason_required');
      if (!change.confirm) throw new ConsentTransitionError('confirm: true is required', 'confirm_required');
      return;
    }
    throw new ConsentTransitionError(`source ${change.source} cannot upgrade consent`, 'forbidden');
  }
}

export class MessagingConsentService {
  private contacts = new ContactsService();

  /** A contact's consent on one channel. Email maps its three statuses
   *  straight across; a channel with no row is `none`. */
  async getStatus(contactId: string, channel: MessageChannel, ex: Executor = getDb()): Promise<MessageConsentStatus> {
    if (channel === 'email') {
      const [c] = await ex.select({ s: emailContacts.marketingStatus }).from(emailContacts).where(eq(emailContacts.id, contactId));
      if (!c) throw new ConsentTransitionError('contact not found', 'not_found');
      return c.s;
    }
    const [row] = await ex
      .select({ status: contactChannelConsent.status })
      .from(contactChannelConsent)
      .where(and(eq(contactChannelConsent.contactId, contactId), eq(contactChannelConsent.channel, channel)));
    return row?.status ?? 'none';
  }

  /** Consent on every channel, for the admin and MCP. */
  async getAll(contactId: string, ex: Executor = getDb()): Promise<Record<MessageChannel, MessageConsentStatus>> {
    return {
      email: await this.getStatus(contactId, 'email', ex),
      sms: await this.getStatus(contactId, 'sms', ex),
      whatsapp: await this.getStatus(contactId, 'whatsapp', ex),
    };
  }

  /**
   * Move a contact's consent on one channel. One event when it changes, none
   * when it doesn't; throws ConsentTransitionError when the rules forbid it.
   */
  async setStatus(
    contactId: string,
    channel: MessageChannel,
    to: MessageConsentStatus,
    change: StatusChange,
    ex?: Executor,
  ): Promise<{ changed: boolean; from: MessageConsentStatus; to: MessageConsentStatus }> {
    if (channel === 'email') {
      if (to === 'none') throw new ConsentTransitionError('email consent has no "none"; use transactional_only', 'forbidden');
      return this.contacts.setMarketingStatus(contactId, to, change, ex);
    }
    const run = async (tx: Executor) => {
      const [contact] = await tx.select({ id: emailContacts.id }).from(emailContacts).where(eq(emailContacts.id, contactId)).for('update');
      if (!contact) throw new ConsentTransitionError('contact not found', 'not_found');
      const [row] = await tx
        .select()
        .from(contactChannelConsent)
        .where(and(eq(contactChannelConsent.contactId, contactId), eq(contactChannelConsent.channel, channel)))
        .for('update');
      const from: MessageConsentStatus = row?.status ?? 'none';
      // A first row at `none` is still recorded, so a number taken from a
      // delivery address carries its "no consent" flag and where it came from.
      if (from === to && row) return { changed: false, from, to };
      checkChannelTransition(from, to, change);
      await tx.insert(contactConsentEvents).values({
        companyId: getSingletonCompanyId(),
        contactId,
        channel,
        fromStatus: row ? from : null,
        toStatus: to,
        source: change.source,
        actor: change.actor,
        reason: change.reason,
        ip: change.ip,
        userAgent: change.userAgent,
        evidence: change.evidence,
      });
      const now = new Date();
      if (row) {
        await tx
          .update(contactChannelConsent)
          .set({ status: to, changedAt: now, source: change.source, ...(change.evidence ? { evidence: change.evidence } : {}) })
          .where(eq(contactChannelConsent.id, row.id));
      } else {
        await tx.insert(contactChannelConsent).values({
          companyId: getSingletonCompanyId(),
          contactId,
          channel,
          status: to,
          changedAt: now,
          source: change.source,
          evidence: change.evidence ?? {},
        });
      }
      return { changed: from !== to || !row, from, to };
    };
    // Always a (sub)transaction: the event and the row share txid_current().
    return (ex ?? getDb()).transaction((tx) => run(tx));
  }

  /** Record "no consent" on a channel for a contact that has no row yet (D5).
   *  Never touches an existing row. */
  async ensureNoConsent(contactId: string, channel: Exclude<MessageChannel, 'email'>, source: string, ex?: Executor): Promise<boolean> {
    const db = ex ?? getDb();
    const [row] = await db
      .select({ id: contactChannelConsent.id })
      .from(contactChannelConsent)
      .where(and(eq(contactChannelConsent.contactId, contactId), eq(contactChannelConsent.channel, channel)));
    if (row) return false;
    await this.setStatus(contactId, channel, 'none', { source, actor: 'system', reason: 'no consent given' }, ex);
    return true;
  }

  // ---- Per-shop opt-outs ----

  async isOptedOut(contactId: string, brandId: string | null | undefined, channel: MessageChannel, ex: Executor = getDb()): Promise<boolean> {
    if (!brandId) return false;
    const [row] = await ex
      .select({ id: contactBrandOptouts.id })
      .from(contactBrandOptouts)
      .where(
        and(eq(contactBrandOptouts.contactId, contactId), eq(contactBrandOptouts.brandId, brandId), eq(contactBrandOptouts.channel, channel)),
      );
    return Boolean(row);
  }

  async listOptOuts(contactId: string, ex: Executor = getDb()) {
    return ex.select().from(contactBrandOptouts).where(eq(contactBrandOptouts.contactId, contactId));
  }

  /** Opt a contact out of (or back into) one shop on one channel. Opting back
   *  in is the person's own choice (preferences page) or an admin's. */
  async setOptOut(
    contactId: string,
    brandId: string,
    channel: MessageChannel,
    optedOut: boolean,
    source: string,
    ex: Executor = getDb(),
  ): Promise<{ changed: boolean }> {
    if (optedOut) {
      const rows = await ex
        .insert(contactBrandOptouts)
        .values({ companyId: getSingletonCompanyId(), contactId, brandId, channel, source })
        .onConflictDoNothing()
        .returning({ id: contactBrandOptouts.id });
      return { changed: rows.length > 0 };
    }
    const rows = await ex
      .delete(contactBrandOptouts)
      .where(and(eq(contactBrandOptouts.contactId, contactId), eq(contactBrandOptouts.brandId, brandId), eq(contactBrandOptouts.channel, channel)))
      .returning({ id: contactBrandOptouts.id });
    return { changed: rows.length > 0 };
  }
}
