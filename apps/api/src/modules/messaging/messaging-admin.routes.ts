/**
 * Admin routes for shops, lists, audiences and each contact's channels
 * (docs/messaging/SPEC.md phase 2). JWT-gated like the rest of the admin;
 * the Claude connector reaches them through admin_get / admin_request.
 *
 *  GET   /messaging/shops                 shops and the sales channels without one
 *  POST  /messaging/shops                 add a shop
 *  PATCH /messaging/shops/:id             edit a shop
 *  GET   /messaging/channels              send mode per channel (email, SMS, WhatsApp)
 *  GET   /messaging/lists                 lists, their usual shop and size
 *  PUT   /messaging/lists/:name           set a list's usual shop
 *  GET   /messaging/rules                 the audience rules, for the builder
 *  GET   /messaging/audiences             saved audiences
 *  POST  /messaging/audiences             save one
 *  PATCH /messaging/audiences/:id         change one
 *  DELETE /messaging/audiences/:id        delete one (refused while another uses it)
 *  POST  /messaging/audiences/preview     count, exclusions and samples for a tree
 *  GET   /messaging/contacts/:id          addresses, consent per channel, shops, opt-outs
 *  PUT   /messaging/contacts/:id/opt-outs opt a contact out of (or back into) a shop
 *  PUT   /messaging/contacts/:id/consent  change SMS / WhatsApp consent (reason + confirm)
 *  GET   /messaging/reports?days=30&kind= messages, engagement and sales by shop and channel
 *  GET   /messaging/whatsapp-templates    WhatsApp templates (approved with Meta, by Content SID)
 *  POST  /messaging/whatsapp-templates    add one
 *  PATCH /messaging/whatsapp-templates/:id edit one, or switch it off
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { asc, eq, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../config/database.js';
import { channels, contactLists, whatsappTemplates } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { getAuthUser, requireAuth } from '../../shared/middleware/auth.js';
import { previewSegment } from '../email/services/audience.service.js';
import { ConsentTransitionError } from '../email/services/contacts.service.js';
import { audit } from '../email/services/operator.service.js';
import { ReportsService } from '../email/services/reports.service.js';
import { AudienceRuleError, describeTree, parseTree, RULE_KEYS } from './audience-rules.js';
import { AudiencesService } from './audiences.service.js';
import { listCounts } from './backfill.service.js';
import { brandForChannel, createBrand, defaultBrand, getBrand, listBrands, updateBrand } from './brands.service.js';
import { channelModes, MESSAGE_CHANNELS } from './channels.js';
import { MessagingConsentService } from './consent.service.js';
import { MessagingContactsService } from './contacts.service.js';
import { maskPhone } from './phone.js';

const actorOf = (r: FastifyRequest) => getAuthUser(r).userId ?? getAuthUser(r).email ?? 'admin';
const ok = <T>(data: T) => ({ success: true as const, data });

async function handled(reply: FastifyReply, fn: () => Promise<unknown>) {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof z.ZodError) return reply.status(400).send({ success: false, error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (err instanceof AudienceRuleError) return reply.status(400).send({ success: false, error: err.message });
    if (err instanceof ConsentTransitionError) return reply.status(err.code === 'not_found' ? 404 : 409).send({ success: false, error: err.message, code: err.code });
    if (err instanceof NotFound) return reply.status(404).send({ success: false, error: err.message });
    if (err instanceof Conflict) return reply.status(409).send({ success: false, error: err.message });
    throw err;
  }
}

class NotFound extends Error {}
class Conflict extends Error {}

const hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'a colour like #3B5266');
const shopBody = z.object({
  channelId: z.string().uuid(),
  displayName: z.string().trim().min(1).max(120),
  fromName: z.string().trim().min(1).max(120).optional(),
  fromEmail: z.string().email(),
  replyTo: z.string().email().optional(),
  baseUrl: z.string().url().refine((u) => u.startsWith('https://') || u.startsWith('http://localhost'), 'use an https:// address'),
  logoUrl: z.string().url().nullable().optional(),
  theme: z.object({ accent: hex.optional(), button: hex.optional() }).optional(),
  footerNote: z.string().max(500).nullable().optional(),
  digestEnabled: z.boolean().optional(),
  digestKind: z.enum(['materials', 'categories']).optional(),
  isActive: z.boolean().optional(),
  whatsappSender: z
    .string()
    .trim()
    .regex(/^(MG[0-9a-fA-F]{32}|\+[1-9]\d{6,14})$/, 'a Messaging Service SID (MG…) or the +44… WhatsApp sender number')
    .nullable()
    .optional(),
  smsSender: z
    .string()
    .trim()
    .regex(/^(MG[0-9a-fA-F]{32}|\+[1-9]\d{6,14}|[A-Za-z0-9 ]{1,11})$/, 'a Messaging Service SID (MG…), a +44… number or an 11-character sender name')
    .nullable()
    .optional(),
});

const RULE_HELP: Record<string, string> = {
  customer_of: 'Bought from a shop: "filament-store", or { shop, min_orders, min_spend, ordered_within_days, first_order_within_days }',
  connected_to: 'Any link to a shop: an order, sign-up, back-in-stock request, basket or import',
  on_list: 'On a list (one name or several)',
  bought: 'Bought particular products: { product_ids, group_ids, category_ids, material, shop, within_days }',
  interested_in: 'Interested in a material or category key, e.g. "material:petg"',
  last_order: 'Last order { within_days } or { older_than_days }, optionally at one { shop }',
  engaged: 'Opened or clicked { within_days, kind: click | open | any }',
  consent: 'Consent on a channel: { channel: email | sms | whatsapp, status }',
  has_address: 'Has a working address on a channel: email, sms or whatsapp',
  received_campaign: 'Was sent a campaign (id or ids)',
  trade: 'Trade customer (true / false)',
  source: 'How the contact first came in (consent source)',
  status: 'Email marketing status: all, transactional_only or never',
  contact_ids: 'These contacts (ids)',
  audience: 'A saved audience, by name or id',
};

export async function messagingAdminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth);
  const db = getDb();
  const audiences = new AudiencesService();
  const consent = new MessagingConsentService();
  const messagingContacts = new MessagingContactsService();

  // ---- Shops ----
  app.get('/messaging/shops', async () => {
    const shops = await listBrands();
    const def = await defaultBrand();
    const used = shops.map((s) => s.channelId);
    const free = await db
      .select({ id: channels.id, slug: channels.slug, name: channels.displayName, kind: channels.kind })
      .from(channels)
      .where(used.length ? notInArray(channels.id, used) : undefined)
      .orderBy(asc(channels.displayName));
    return ok({ shops: shops.map((s) => ({ ...s, isDefault: s.id === def?.id })), channelsWithoutShop: free });
  });

  app.post('/messaging/shops', (req, reply) =>
    handled(reply, async () => {
      const b = shopBody.parse(req.body);
      const taken = await brandForChannel(b.channelId);
      if (taken) throw new Conflict(`that sales channel already has a shop: ${taken.displayName}`);
      const [channel] = await db.select({ id: channels.id }).from(channels).where(eq(channels.id, b.channelId));
      if (!channel) throw new NotFound('no sales channel with that id');
      const shop = await createBrand({ ...b, theme: b.theme as Record<string, string> | undefined });
      await audit('admin:create_shop', actorOf(req), { displayName: b.displayName }, true, shop.id);
      return shop;
    }),
  );

  app.patch('/messaging/shops/:id', (req, reply) =>
    handled(reply, async () => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const b = shopBody.omit({ channelId: true }).partial().parse(req.body);
      const current = await getBrand(id);
      if (!current) throw new NotFound('no shop with that id');
      const theme = b.theme ? { ...current.theme, ...b.theme } : undefined;
      const shop = await updateBrand(id, { ...b, theme });
      await audit('admin:update_shop', actorOf(req), { fields: Object.keys(b) }, true, id);
      return shop;
    }),
  );

  app.get('/messaging/channels', async () => ok({ modes: channelModes(), channels: MESSAGE_CHANNELS }));

  app.get('/messaging/reports', (req, reply) =>
    handled(reply, async () => {
      const q = z.object({ days: z.coerce.number().int().min(1).max(730).default(30), kind: z.string().max(60).optional() }).parse(req.query);
      return new ReportsService().shopReport(q.days, new Date(), q.kind);
    }),
  );

  // ---- WhatsApp templates ----
  const templateBody = z.object({
    brandId: z.string().uuid().nullable().optional(),
    name: z.string().trim().min(1).max(120),
    contentSid: z.string().trim().regex(/^HX[0-9a-fA-F]{32}$/, "a Twilio Content SID (HX…), from the template's page in Twilio"),
    category: z.enum(['marketing', 'utility']),
    language: z.string().trim().min(2).max(16).default('en_GB'),
    body: z.string().trim().min(1).max(1024),
    isActive: z.boolean().optional(),
  });
  // The fill-ins a template needs: its highest {{n}}.
  const variablesIn = (body: string) => Math.max(0, ...[...body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])));

  app.get('/messaging/whatsapp-templates', async () => ok(await db.select().from(whatsappTemplates).orderBy(asc(whatsappTemplates.name))));

  app.post('/messaging/whatsapp-templates', (req, reply) =>
    handled(reply, async () => {
      const b = templateBody.parse(req.body);
      if (b.brandId && !(await getBrand(b.brandId))) throw new NotFound('no shop with that id');
      const [clash] = await db.select({ id: whatsappTemplates.id }).from(whatsappTemplates).where(eq(whatsappTemplates.contentSid, b.contentSid));
      if (clash) throw new Conflict('that Content SID is already registered');
      const [row] = await db
        .insert(whatsappTemplates)
        .values({ companyId: getSingletonCompanyId(), brandId: b.brandId ?? null, name: b.name, contentSid: b.contentSid, category: b.category, language: b.language, body: b.body, variables: variablesIn(b.body), isActive: b.isActive ?? true })
        .returning();
      await audit('admin:add_whatsapp_template', actorOf(req), { name: b.name, category: b.category }, true, row!.id);
      return row;
    }),
  );

  app.patch('/messaging/whatsapp-templates/:id', (req, reply) =>
    handled(reply, async () => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const b = templateBody.partial().parse(req.body);
      const [row] = await db
        .update(whatsappTemplates)
        .set({ ...b, ...(b.body !== undefined ? { variables: variablesIn(b.body) } : {}), updatedAt: new Date() })
        .where(eq(whatsappTemplates.id, id))
        .returning();
      if (!row) throw new NotFound('no template with that id');
      await audit('admin:update_whatsapp_template', actorOf(req), { fields: Object.keys(b) }, true, id);
      return row;
    }),
  );

  // ---- Lists ----
  app.get('/messaging/lists', async () => {
    const shops = await listBrands();
    const lists = await listCounts();
    return ok(lists.map((l) => ({ ...l, shopName: shops.find((s) => s.id === l.defaultBrandId)?.displayName ?? null })));
  });

  app.put('/messaging/lists/:name', (req, reply) =>
    handled(reply, async () => {
      const { name } = z.object({ name: z.string().min(1).max(120) }).parse(req.params);
      const b = z.object({ defaultBrandId: z.string().uuid().nullable() }).parse(req.body);
      if (b.defaultBrandId && !(await getBrand(b.defaultBrandId))) throw new NotFound('no shop with that id');
      const [row] = await db
        .insert(contactLists)
        .values({ companyId: getSingletonCompanyId(), name, defaultBrandId: b.defaultBrandId })
        .onConflictDoUpdate({ target: contactLists.name, set: { defaultBrandId: b.defaultBrandId } })
        .returning();
      await audit('admin:set_list_shop', actorOf(req), { list: name, shop: b.defaultBrandId }, true, name);
      return row;
    }),
  );

  // ---- Audiences ----
  app.get('/messaging/rules', async () => ok(RULE_KEYS.map((key) => ({ key, help: RULE_HELP[key] ?? '' }))));

  app.get('/messaging/audiences', async () => ok(await audiences.list()));

  const audienceBody = z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(1000).nullable().optional(), tree: z.record(z.unknown()) });

  app.post('/messaging/audiences', (req, reply) =>
    handled(reply, async () => {
      const b = audienceBody.parse(req.body);
      const a = await audiences.create(b, actorOf(req));
      await audit('admin:save_audience', actorOf(req), { name: a.name }, true, a.id);
      return a;
    }),
  );

  app.patch('/messaging/audiences/:id', (req, reply) =>
    handled(reply, async () => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const a = await audiences.update(id, audienceBody.partial().parse(req.body));
      await audit('admin:update_audience', actorOf(req), { name: a.name }, true, id);
      return a;
    }),
  );

  app.delete('/messaging/audiences/:id', (req, reply) =>
    handled(reply, async () => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      await audiences.remove(id);
      await audit('admin:delete_audience', actorOf(req), {}, true, id);
      return { deleted: true };
    }),
  );

  app.post('/messaging/audiences/preview', (req, reply) =>
    handled(reply, async () => {
      const b = z
        .object({
          tree: z.record(z.unknown()),
          brandId: z.string().uuid().nullable().optional(),
          class: z.enum(['marketing', 'service', 'requested_service']).default('marketing'),
        })
        .parse(req.body);
      const tree = parseTree(b.tree);
      return previewSegment(tree, { class: b.class, kind: 'manual', brandId: b.brandId ?? (await defaultBrand())?.id ?? null });
    }),
  );

  app.post('/messaging/audiences/describe', (req, reply) =>
    handled(reply, async () => {
      const b = z.object({ tree: z.record(z.unknown()) }).parse(req.body);
      return { description: describeTree(parseTree(b.tree)) };
    }),
  );

  // ---- A contact's channels ----
  app.get('/messaging/contacts/:id', (req, reply) =>
    handled(reply, async () => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const shops = await listBrands();
      const name = (brandId: string) => shops.find((s) => s.id === brandId)?.displayName ?? brandId;
      const [addresses, status, links, optOuts] = await Promise.all([
        messagingContacts.addresses(id),
        consent.getAll(id).catch(() => null),
        messagingContacts.brands(id),
        consent.listOptOuts(id),
      ]);
      if (!status) throw new NotFound('no contact with that id');
      return {
        addresses: addresses.map((a) => ({ channel: a.channel, address: a.channel === 'email' ? a.address : maskPhone(a.address), deliverability: a.deliverability, source: a.source })),
        consent: status,
        shops: links.map((l) => ({ ...l, shopName: name(l.brandId) })),
        optOuts: optOuts.map((o) => ({ brandId: o.brandId, shopName: name(o.brandId), channel: o.channel, source: o.source, createdAt: o.createdAt })),
      };
    }),
  );

  app.put('/messaging/contacts/:id/opt-outs', (req, reply) =>
    handled(reply, async () => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const b = z.object({ brandId: z.string().uuid(), channel: z.enum(MESSAGE_CHANNELS), optedOut: z.boolean() }).parse(req.body);
      if (!(await getBrand(b.brandId))) throw new NotFound('no shop with that id');
      const r = await consent.setOptOut(id, b.brandId, b.channel, b.optedOut, 'admin_ui');
      await audit('admin:set_shop_opt_out', actorOf(req), b, true, id);
      return r;
    }),
  );

  app.put('/messaging/contacts/:id/consent', (req, reply) =>
    handled(reply, async () => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const b = z
        .object({
          channel: z.enum(['sms', 'whatsapp']),
          status: z.enum(['none', 'transactional_only', 'all', 'never']),
          reason: z.string().trim().min(1),
          confirm: z.literal(true),
        })
        .parse(req.body);
      const r = await consent.setStatus(id, b.channel, b.status, { source: 'admin_ui', actor: actorOf(req), reason: b.reason, confirm: true });
      await audit('admin:set_channel_consent', actorOf(req), { channel: b.channel, to: b.status }, true, id);
      return r;
    }),
  );
}
