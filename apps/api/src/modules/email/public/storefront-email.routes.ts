/**
 * What the storefronts tell the email system (runbook section 12 step 10),
 * with their `storefront:write` key:
 *
 *  POST /storefront/email/consent    the checkout's marketing tick box:
 *        ticked → `all` (a form the person submitted; soft opt-in wording),
 *        unticked → `transactional_only`. Both recorded with the form as
 *        evidence. Never moves a `never` contact.
 *  POST /storefront/email/subscribe  the newsletter / footer form: active
 *        opt-in → `all`, with the interests the person picked.
 *  POST /storefront/email/cart       the basket at checkout start, with the
 *        shopper's address, for abandoned-basket emails.
 *  POST /storefront/messaging/consent a ticked "Text me offers" (or, later,
 *        WhatsApp) box: the number is stored and that channel's consent set
 *        to `all`, with the wording as evidence (docs/messaging phase 4).
 *        Email consent is untouched. Never moves a `never`.
 *
 * Contacts created here are address-verified with Bouncer in the background
 * (sources checkout / signup_form).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { getSingletonCompanyId } from '../../../shared/auth/company.js';
import { emailCarts, emailContacts } from '../../../db/schema/index.js';
import { apiKeyAuth, getApiKeyContext } from '../../../shared/middleware/api-key.js';
import type { FastifyRequest } from 'fastify';
import { brandForChannel } from '../../messaging/brands.service.js';
import { MessagingContactsService, type BrandVia } from '../../messaging/contacts.service.js';
import { MessagingConsentService } from '../../messaging/consent.service.js';
import { addInterestPoints, MATERIAL_KEYS } from '../lib/interests.js';
import { ConsentTransitionError, ContactsService } from '../services/contacts.service.js';
import { getEmailSettings } from '../services/settings.service.js';

const messaging = new MessagingContactsService();
const channelConsent = new MessagingConsentService();

/** Record which shop the person reached us through: the calling storefront's
 *  key names its sales channel (docs/messaging/SPEC.md 4.2). Never fails the
 *  request it is part of. */
async function connectToShop(request: FastifyRequest, contactId: string, via: BrandVia): Promise<void> {
  try {
    const brand = await brandForChannel(getApiKeyContext(request).channelId);
    if (brand) await messaging.connect(contactId, brand.id, via);
  } catch {
    // Best effort.
  }
}

const who = z.object({ ip: z.string().max(64).optional(), userAgent: z.string().max(500).optional() });

export async function storefrontEmailRoutes(app: FastifyInstance) {
  app.addHook('preHandler', apiKeyAuth(['storefront:write']));
  const contacts = new ContactsService();

  app.post('/storefront/email/consent', async (request, reply) => {
    const b = z
      .object({ email: z.string().email().max(320), granted: z.boolean(), form: z.enum(['checkout', 'signup_form']).default('checkout'), wording: z.string().max(500).optional() })
      .merge(who)
      .parse(request.body);
    const evidence = { form: b.form, wording: b.wording, ip: b.ip, userAgent: b.userAgent, at: new Date().toISOString() };
    try {
      const { contact } = await contacts.findOrCreateByEmail(b.email, {
        source: b.form,
        actor: 'person',
        initialStatus: b.granted ? 'all' : 'transactional_only',
        evidence,
        ip: b.ip,
        userAgent: b.userAgent,
      });
      if (contact.marketingStatus !== 'never') {
        await contacts.setMarketingStatus(contact.id, b.granted ? 'all' : 'transactional_only', {
          source: b.form,
          actor: 'person',
          ip: b.ip,
          userAgent: b.userAgent,
          evidence,
        });
      }
      await connectToShop(request, contact.id, b.form === 'signup_form' ? 'signup' : 'checkout');
      return { success: true, data: { ok: true } };
    } catch (err) {
      if (err instanceof ConsentTransitionError) return reply.status(422).send({ success: false, error: 'could not record consent' });
      throw err;
    }
  });

  app.post('/storefront/email/subscribe', async (request, reply) => {
    const b = z
      .object({ email: z.string().email().max(320), interests: z.array(z.string()).max(20).default([]), wording: z.string().max(500).optional() })
      .merge(who)
      .parse(request.body);
    const evidence = { form: 'signup_form', wording: b.wording, ip: b.ip, userAgent: b.userAgent, at: new Date().toISOString() };
    try {
      const { contact } = await contacts.findOrCreateByEmail(b.email, { source: 'signup_form', actor: 'person', initialStatus: 'all', evidence, ip: b.ip, userAgent: b.userAgent });
      if (contact.marketingStatus === 'transactional_only') {
        await contacts.setMarketingStatus(contact.id, 'all', { source: 'signup_form', actor: 'person', ip: b.ip, userAgent: b.userAgent, evidence });
      }
      const keys = b.interests.filter((k) => MATERIAL_KEYS.includes(k));
      if (keys.length) {
        const s = await getEmailSettings();
        const fresh = (await contacts.get(contact.id))!;
        await getDb()
          .update(emailContacts)
          .set({ interests: addInterestPoints(fresh.interests, keys, s.interest_decay.interested_threshold + 2, new Date()) })
          .where(eq(emailContacts.id, contact.id));
      }
      await connectToShop(request, contact.id, 'signup');
      // The same answer whether or not the address was new: no enumeration.
      return { success: true, data: { ok: true } };
    } catch (err) {
      if (err instanceof ConsentTransitionError) return reply.status(422).send({ success: false, error: 'could not subscribe' });
      throw err;
    }
  });

  app.post('/storefront/messaging/consent', async (request, reply) => {
    const b = z
      .object({
        email: z.string().email().max(320),
        channel: z.enum(['sms', 'whatsapp']),
        phone: z.string().min(6).max(40),
        form: z.enum(['checkout', 'signup_form']).default('checkout'),
        wording: z.string().min(5).max(500),
      })
      .merge(who)
      .parse(request.body);
    const evidence = { form: b.form, wording: b.wording, ip: b.ip, userAgent: b.userAgent, at: new Date().toISOString() };
    try {
      // A new contact gets no email marketing from this box.
      const { contact } = await contacts.findOrCreateByEmail(b.email, { source: b.form, actor: 'person', initialStatus: 'transactional_only', evidence, ip: b.ip, userAgent: b.userAgent });
      const added = await messaging.addAddress(contact.id, b.channel, b.phone, b.form);
      if (added.status === 'invalid') return reply.status(400).send({ success: false, error: 'not a phone number we can text' });
      if (added.status === 'other_contact') return reply.status(409).send({ success: false, error: 'that number belongs to another customer' });
      if ((await channelConsent.getStatus(contact.id, b.channel)) !== 'never') {
        await channelConsent.setStatus(contact.id, b.channel, 'all', { source: b.form, actor: 'person', ip: b.ip, userAgent: b.userAgent, evidence });
      }
      await connectToShop(request, contact.id, b.form === 'signup_form' ? 'signup' : 'checkout');
      return { success: true, data: { ok: true } };
    } catch (err) {
      if (err instanceof ConsentTransitionError) return reply.status(422).send({ success: false, error: 'could not record consent' });
      throw err;
    }
  });

  app.post('/storefront/email/cart', async (request, reply) => {
    const b = z
      .object({
        cartId: z.string().min(1).max(100),
        channel: z.string().min(1).max(64).default('storefront'),
        email: z.string().email().max(320),
        lines: z.array(z.object({ productId: z.string().uuid(), quantity: z.number().int().min(1).max(999), priceGbp: z.string().nullable().optional() })).max(100),
      })
      .parse(request.body);
    try {
      const { contact } = await contacts.findOrCreateByEmail(b.email, { source: 'checkout', actor: 'person' });
      const now = new Date();
      await getDb()
        .insert(emailCarts)
        .values({ companyId: getSingletonCompanyId(), externalCartId: b.cartId, channel: b.channel, salesChannelId: getApiKeyContext(request).channelId, contactId: contact.id, lines: b.lines, updatedAt: now })
        .onConflictDoUpdate({ target: [emailCarts.channel, emailCarts.externalCartId], set: { contactId: contact.id, lines: b.lines, updatedAt: now, orderedAt: null } });
      await connectToShop(request, contact.id, 'basket');
      return { success: true, data: { ok: true } };
    } catch (err) {
      if (err instanceof ConsentTransitionError) return reply.status(422).send({ success: false, error: 'invalid address' });
      throw err;
    }
  });
}
