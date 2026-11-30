/**
 * The `email_` MCP tools (spec § MCP interface; runbook section 10). Each tool
 * is plain data — name, description, input schema, handler — so the MCP
 * server registers them and tests can call them through a real MCP client.
 *
 * Guard rails, as the descriptions tell Claude:
 *  - Claude can draft, preview and schedule freely. A marketing campaign
 *    Claude schedules for more than `approval_threshold` contacts (50) goes to
 *    `pending_approval` and waits for a person.
 *  - Approval needs a person: `email_approve_campaign` only works for an MCP
 *    key carrying the `email:approve` scope (Roger's); otherwise use the admin.
 *  - Test sends go only to EMAIL_TEST_ALLOWLIST.
 *  - `never` and any upgrade to `all` need `confirm: true` and a reason.
 *  - Imports are dry runs unless given the id of a dry run of the same file.
 *  - Every call is written to `email_audit` with addresses masked.
 */
import { resolve } from 'node:path';
import { z } from 'zod';
import { previewSegment, segmentSchema } from '../services/audience.service.js';
import { AbService } from '../services/ab.service.js';
import { CampaignsService } from '../services/campaigns.service.js';
import { ContactsService } from '../services/contacts.service.js';
import { ImportsService, LIST_TYPES, saveUploadedCsv } from '../services/imports.service.js';
import { contactFilterSchema, OperatorService } from '../services/operator.service.js';
import { ReportsService } from '../services/reports.service.js';
import { getEmailSettings, updateEmailSettings } from '../services/settings.service.js';
import { renderForSamples } from '../templates/render.js';
import { TEMPLATE_KEYS } from '../templates/registry.js';
import { BLOCK_TYPES, type Block } from '../templates/blocks.js';
import { DigestService } from '../services/digest.service.js';
import type { Contact } from '../services/contacts.service.js';
import { AudiencesService } from '../../messaging/audiences.service.js';
import { listCounts } from '../../messaging/backfill.service.js';
import { defaultBrand, getBrand, listBrands } from '../../messaging/brands.service.js';
import { MessagingConsentService } from '../../messaging/consent.service.js';
import { getDb } from '../../../config/database.js';
import { whatsappTemplates } from '../../../db/schema/index.js';

export interface ToolContext {
  /** `claude`, or `mcp:<key prefix>` for a key allowed to approve. */
  actor: string;
  canApprove: boolean;
}

export interface EmailTool {
  name: string;
  description: string;
  input: z.ZodRawShape;
  handler: (args: any, ctx: ToolContext) => Promise<unknown>;
}

const blockSchema = z.object({ type: z.enum(BLOCK_TYPES as [string, ...string[]]), props: z.record(z.unknown()) });
const operator = () => new OperatorService();
const campaigns = () => new CampaignsService();

const campaignShape = {
  name: z.string().min(1).describe('Internal name'),
  kind: z.enum(['manual', 'weekly_digest', 'new_product', 'automation']).default('manual'),
  class: z.enum(['marketing', 'service', 'requested_service']).default('marketing'),
  segment: segmentSchema.default({}).describe('Who. Either the flat form {status, interests_any, interests_all, is_trade, last_order_within_days, last_order_older_than_days, engaged_within_days, source, lists_any, exclude_campaign_ids, contact_ids} or a rule tree: groups all / any / none of rules customer_of, connected_to, on_list, bought, interested_in, last_order, engaged, consent, has_address, received_campaign, trade, source, status, contact_ids, audience. E.g. {"all": [{"customer_of": "filament-store"}], "none": [{"customer_of": "clothes-shop"}]}'),
  shop: z.string().optional().describe('The shop it goes out as (slug, name or id; see email_list_shops). Its name, address, colours and links. Default: the main shop.'),
  channel: z.enum(['email', 'sms', 'whatsapp']).default('email').describe('sms: a text message to people with SMS consent; give sms_text. whatsapp: an approved template to people with WhatsApp consent; give whatsapp_template and template_variables. SMS and WhatsApp marketing always wait for a person to approve.'),
  whatsapp_template: z.string().optional().describe('A WhatsApp template, by name or id (see email_list_whatsapp_templates)'),
  template_variables: z.array(z.string()).optional().describe("The template's fill-ins in order: {{1}}, {{2}}…"),
  sms_text: z.string().max(1000).optional().describe("An SMS campaign's text. The shop's name goes in front and \"Reply STOP to opt out\" at the end on marketing; keep it under ~120 characters for one message."),
  subject: z.string().default(''),
  preheader: z.string().optional(),
  template_key: z.enum(TEMPLATE_KEYS as [string, ...string[]]).default('manual'),
  content: z.array(blockSchema).default([]).describe(`Ordered blocks: ${BLOCK_TYPES.join(', ')}`),
  scheduled_at: z.string().datetime().optional().describe('ISO time; default: when scheduled'),
  send_window_minutes: z.number().int().min(0).max(1440).default(0),
  subject_b: z.string().optional().describe('A/B: a second subject line (audience ≥ 200 splits 10%/10%, winner by clicks after 2 hours)'),
};

export const EMAIL_TOOLS: EmailTool[] = [
  {
    name: 'email_list_contacts',
    description: 'List email contacts, filtered by status, deliverability, interest key, engagement, trade, last order or source. Paged. Read only.',
    input: contactFilterSchema.shape,
    handler: (a) => operator().listContacts(a),
  },
  {
    name: 'email_get_contact',
    description: "One contact: consent history, the last 50 sends with their events, interest scores, orders summary. Read only. Give the contact's id or address.",
    input: { id: z.string().uuid().optional(), email: z.string().optional() },
    handler: async (a) => {
      const id = a.id ?? (a.email ? (await new ContactsService().getByEmail(a.email))?.id : undefined);
      if (!id) throw new Error('contact not found');
      const c = await operator().getContact(id);
      if (!c) throw new Error('contact not found');
      return c;
    },
  },
  {
    name: 'email_set_marketing_status',
    description:
      'Change a contact\'s marketing status (all | transactional_only | never) with a reason. Setting never, or any upgrade to all, needs confirm: true. A downgrade always works. Logged as a consent event.',
    input: {
      contact_id: z.string().uuid(),
      status: z.enum(['all', 'transactional_only', 'never']),
      reason: z.string().min(3),
      confirm: z.boolean().default(false),
    },
    handler: (a, ctx) =>
      new ContactsService().setMarketingStatus(a.contact_id, a.status, { source: 'mcp', actor: ctx.actor, reason: a.reason, confirm: a.confirm }),
  },
  {
    name: 'email_import_csv',
    description:
      'Import a contact list (bounces, spam_reports, unsubscribes or contacts). dry_run defaults to true and returns the report; a live run needs dry_run_id from a dry run of the same file. Give the CSV as text, or a file_path under imports/. Run bounces → spam_reports → unsubscribes → contacts. Imports never upgrade consent.',
    input: {
      list_type: z.enum(LIST_TYPES),
      csv: z.string().optional(),
      file_path: z.string().optional(),
      filename: z.string().optional(),
      dry_run: z.boolean().default(true),
      dry_run_id: z.string().uuid().optional(),
      default_interests: z.array(z.string()).optional(),
      consent_source: z.string().optional(),
      list_name: z.string().max(60).optional().describe('Tag every contact in the file with this list, e.g. "Maki"; target it later with segment.lists_any'),
    },
    handler: async (a, ctx) => {
      let path: string;
      if (a.csv) {
        path = await saveUploadedCsv(a.csv);
      } else if (a.file_path) {
        const root = resolve(process.cwd(), '../../imports');
        path = resolve(root, a.file_path.replace(/^imports\//, ''));
        if (!path.startsWith(root)) throw new Error('file_path must be inside imports/');
      } else throw new Error('give csv or file_path');
      return new ImportsService().run({
        filePath: path,
        filename: a.filename ?? (a.file_path ? a.file_path.split('/').pop() : 'mcp-upload.csv'),
        listType: a.list_type,
        dryRun: a.dry_run,
        dryRunId: a.dry_run_id,
        defaultInterests: a.default_interests,
        consentSource: a.consent_source ?? 'mcp',
        listName: a.list_name,
        actor: ctx.actor,
      });
    },
  },
  {
    name: 'email_get_import',
    description: 'An import\'s report and conflicts, or the latest imports when no id is given. Read only.',
    input: { id: z.string().uuid().optional() },
    handler: async (a) => (a.id ? new ImportsService().get(a.id) : new ImportsService().list(20)),
  },
  {
    name: 'email_preview_segment',
    description: 'How many contacts a segment reaches after the gate (consent, deliverability, marketing gap, pause), with 10 masked samples. Read only.',
    input: {
      segment: segmentSchema.default({}).describe('Who. Either the flat form {status, interests_any, interests_all, is_trade, last_order_within_days, last_order_older_than_days, engaged_within_days, source, lists_any, exclude_campaign_ids, contact_ids} or a rule tree: groups all / any / none of rules customer_of, connected_to, on_list, bought, interested_in, last_order, engaged, consent, has_address, received_campaign, trade, source, status, contact_ids, audience. E.g. {"all": [{"customer_of": "filament-store"}], "none": [{"customer_of": "clothes-shop"}]}'),
      class: z.enum(['marketing', 'service', 'requested_service']).default('marketing'),
      kind: z.string().default('manual'),
      shop: z.string().optional().describe('The shop it would go out as: its opt-outs are left out. Default: the main shop.'),
      channel: z.enum(['email', 'sms', 'whatsapp']).default('email').describe('sms / whatsapp: who a text or WhatsApp message would reach (that channel\'s consent and a working number)'),
    },
    handler: async (a) =>
      previewSegment(a.segment, {
        class: a.class,
        kind: a.kind,
        brandId: (await shopRef(a.shop))?.id ?? null,
        channel: a.channel,
        template: a.channel === 'whatsapp' ? { category: a.class === 'marketing' ? 'marketing' : 'utility' } : null,
      }),
  },
  {
    name: 'email_create_campaign',
    description: 'Create a campaign. It always stays a draft until email_schedule_campaign. Optional subject_b makes it an A/B test.',
    input: campaignShape,
    handler: async (a, ctx) => {
      const c = await campaigns().create(
        {
          name: a.name,
          kind: a.kind,
          class: a.class,
          segment: a.segment,
          subject: a.subject,
          preheader: a.preheader,
          templateKey: a.template_key,
          content: a.content as Block[],
          scheduledAt: a.scheduled_at ? new Date(a.scheduled_at) : null,
          sendWindowMinutes: a.send_window_minutes,
          brandId: (await shopRef(a.shop))?.id,
          channel: a.channel,
          bodyText: a.sms_text ?? null,
          templateId: (await templateRef(a.whatsapp_template))?.id ?? null,
          templateVariables: a.template_variables ?? null,
        },
        ctx.actor,
      );
      if (a.subject_b) await new AbService().createVariant(c.id, a.subject_b, ctx.actor);
      return c;
    },
  },
  {
    name: 'email_update_campaign',
    description: 'Edit a draft, pending or scheduled campaign (it goes back to draft). Read the campaign first with email_get_campaign_report.',
    input: { id: z.string().uuid(), ...Object.fromEntries(Object.entries(campaignShape).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])) },
    handler: async (a) =>
      campaigns().update(a.id, {
        ...(a.shop !== undefined ? { brandId: (await shopRef(a.shop))?.id ?? null } : {}),
        ...(a.channel !== undefined ? { channel: a.channel } : {}),
        ...(a.sms_text !== undefined ? { bodyText: a.sms_text } : {}),
        ...(a.whatsapp_template !== undefined ? { templateId: (await templateRef(a.whatsapp_template))?.id ?? null } : {}),
        ...(a.template_variables !== undefined ? { templateVariables: a.template_variables } : {}),
        name: a.name,
        segment: a.segment,
        subject: a.subject,
        preheader: a.preheader,
        templateKey: a.template_key,
        content: a.content,
        scheduledAt: a.scheduled_at ? new Date(a.scheduled_at) : undefined,
        sendWindowMinutes: a.send_window_minutes,
      }),
  },
  {
    name: 'email_render_preview',
    description: 'The campaign rendered (subject, HTML, text) as three real contacts would see it: one with interests, one trade, one new. Read only.',
    input: { id: z.string().uuid(), html: z.boolean().default(false).describe('Include the HTML (large)') },
    handler: async (a) => {
      const c = await campaigns().get(a.id);
      const digest = new DigestService();
      const per =
        c.kind === 'weekly_digest'
          ? async (contact: Contact) => (await digest.buildFor([contact], new Date(), undefined, await getBrand(c.brandId))).get(contact.id)?.blocks ?? null
          : undefined;
      const previews = await renderForSamples({ id: c.id, templateKey: c.templateKey, class: c.class, kind: c.kind, subject: c.subject, preheader: c.preheader, content: c.content as Block[], utmCampaign: c.utmCampaign, brandId: c.brandId }, 3, per);
      return previews.map((p) => ({ label: p.label, subject: p.subject, text: p.text, ...(a.html ? { html: p.html } : {}) }));
    },
  },
  {
    name: 'email_send_test',
    description: 'Send the campaign to test addresses. Only addresses on EMAIL_TEST_ALLOWLIST; always allowed. In sandbox mode SendGrid delivers nothing.',
    input: { id: z.string().uuid(), emails: z.array(z.string()).min(1).max(10) },
    handler: (a, ctx) => operator().sendTest(a.id, a.emails, ctx.actor),
  },
  {
    name: 'email_schedule_campaign',
    description:
      'Schedule a draft. Marketing that Claude schedules for more than the approval threshold (50 contacts) becomes pending_approval and waits for a person; otherwise it is scheduled.',
    input: { id: z.string().uuid(), scheduled_at: z.string().datetime().optional() },
    handler: (a, ctx) => campaigns().schedule(a.id, { actor: ctx.actor, scheduledAt: a.scheduled_at ? new Date(a.scheduled_at) : undefined }),
  },
  {
    name: 'email_approve_campaign',
    description: 'Approve a pending campaign. Approval is a human check: it only works from an MCP key with the email:approve scope; otherwise approve it in the admin (Messaging → Campaigns).',
    input: { id: z.string().uuid() },
    handler: (a, ctx) => {
      if (!ctx.canApprove) throw new Error('approval needs a person: approve it in the admin (Messaging → Campaigns → Approval queue)');
      return campaigns().approve(a.id, ctx.actor);
    },
  },
  {
    name: 'email_cancel_campaign',
    description: 'Cancel a campaign (and its queued sends) before it has finished.',
    input: { id: z.string().uuid() },
    handler: (a) => campaigns().cancel(a.id),
  },
  {
    name: 'email_pause_campaign',
    description: 'Pause a campaign that is sending; its queued sends wait.',
    input: { id: z.string().uuid() },
    handler: (a) => campaigns().pause(a.id),
  },
  {
    name: 'email_resume_campaign',
    description: 'Resume a paused campaign: its queued sends go out again within the rate limit.',
    input: { id: z.string().uuid() },
    handler: (a) => campaigns().resume(a.id),
  },
  {
    name: 'email_get_campaign_report',
    description: 'A campaign and its report: sent, delivered, clicked, orders, revenue per 1,000 sent, unsubscribes, complaints, per-link clicks, A/B results. Lists recent campaigns when no id is given. Read only.',
    input: { id: z.string().uuid().optional(), status: z.enum(['draft', 'pending_approval', 'scheduled', 'sending', 'paused', 'sent', 'cancelled']).optional() },
    handler: async (a) => {
      if (!a.id) return campaigns().list({ status: a.status, limit: 50 });
      return { campaign: await campaigns().get(a.id), report: await new ReportsService().campaignReport(a.id) };
    },
  },
  {
    name: 'email_list_automations',
    description: 'Each automation with its switch, cadence and policy settings, and its last 30 days. Read only.',
    input: {},
    handler: () => operator().automations(),
  },
  {
    name: 'email_update_automation',
    description: 'Switch an automation on or off, or change its cadence and policy settings (discount_allowed, discount_code, …).',
    input: { key: z.string(), settings: z.record(z.unknown()) },
    handler: (a, ctx) => operator().updateAutomation(a.key, a.settings, ctx.actor),
  },
  {
    name: 'email_get_deliverability',
    description: '7- and 30-day bounce and complaint rates by class, the auto-pause thresholds, send mode, pause state, last webhook event, last suppression reconciliation, rate limit. Read only.',
    input: {},
    handler: () => operator().deliverability(),
  },
  {
    name: 'email_pause_marketing',
    description: 'Global kill switch: stop every marketing send now (queued marketing waits). Order and requested mail still go.',
    input: { reason: z.string().min(3) },
    handler: (a, ctx) => operator().setMarketingPaused(true, ctx.actor, a.reason),
  },
  {
    name: 'email_resume_marketing',
    description: 'Lift the global marketing pause.',
    input: {},
    handler: (_a, ctx) => operator().setMarketingPaused(false, ctx.actor),
  },
  {
    name: 'email_get_settings',
    description: 'Every email setting (rate limit, send window, marketing gap, approval threshold, digest day/time, decay, automations…). Read only.',
    input: {},
    handler: () => getEmailSettings(),
  },
  {
    name: 'email_update_settings',
    description: 'Change email settings. Each value must have the same shape as its current value; logged.',
    input: { settings: z.record(z.unknown()) },
    handler: (a, ctx) => updateEmailSettings(a.settings, ctx.actor),
  },
  {
    name: 'email_record_consent',
    description: 'Record consent gathered elsewhere (a trade show, a phone call): status all or transactional_only, with where it came from and evidence text. Logged as a consent event.',
    input: { email: z.string(), status: z.enum(['all', 'transactional_only']).default('all'), source: z.string().min(2), evidence: z.string().min(5) },
    handler: (a, ctx) => operator().recordConsent(a.email, { source: a.source, evidence: a.evidence, status: a.status }, ctx.actor, 'mcp'),
  },
  {
    name: 'email_write_weekly_content',
    description: "Write this week's featured paragraph (markdown) for a material, or a deal, used by the weekly digest. key: material:pla, material:petg, … or all. week: the Monday, YYYY-MM-DD (default this week).",
    input: {
      key: z.string(),
      kind: z.enum(['featured', 'deal']).default('featured'),
      body: z.string().min(5),
      title: z.string().optional(),
      url: z.string().url().optional(),
      price_gbp: z.string().optional(),
      saving_gbp: z.string().optional(),
      week: z.string().optional(),
    },
    handler: (a, ctx) =>
      operator().writeWeeklyContent({ key: a.key, kind: a.kind, body: a.body, title: a.title, url: a.url, priceGbp: a.price_gbp, savingGbp: a.saving_gbp, week: a.week }, ctx.actor),
  },
  {
    name: 'email_list_shops',
    description: 'The shops that send messages: slug, name, From name and address, web address, whether active, and which is the default. Also the lists with their usual shop and size. Read only.',
    input: {},
    handler: async () => {
      const def = await defaultBrand();
      const shops = (await listBrands()).map((b) => ({
        slug: b.channelSlug,
        id: b.id,
        name: b.displayName,
        from: `${b.fromName} <${b.fromEmail}>`,
        baseUrl: b.baseUrl,
        active: b.isActive,
        isDefault: b.id === def?.id,
      }));
      return { shops, lists: await listCounts() };
    },
  },
  {
    name: 'email_list_audiences',
    description: 'Saved audiences: name, description, the rules in words and the rule tree. Use one in a segment with {"audience": "<name>"}. Read only.',
    input: {},
    handler: async () => (await new AudiencesService().list()).map((a) => ({ id: a.id, name: a.name, description: a.description, summary: a.summary, tree: a.tree })),
  },
  {
    name: 'email_save_audience',
    description:
      'Save a rule tree under a name (creates it, or replaces the rules of the audience with that name). The tree is checked first: unknown shops, lists of rules or an audience that includes itself are refused. Preview it with email_preview_segment.',
    input: {
      name: z.string().min(1).max(120),
      description: z.string().max(1000).optional(),
      tree: z.record(z.unknown()).describe('e.g. {"all": [{"customer_of": "filament-store"}], "none": [{"customer_of": "clothes-shop"}]}'),
    },
    handler: async (a, ctx) => {
      const svc = new AudiencesService();
      const existing = (await svc.list()).find((x) => x.name === a.name.trim());
      return existing
        ? svc.update(existing.id, { tree: a.tree, ...(a.description !== undefined ? { description: a.description } : {}) })
        : svc.create({ name: a.name, description: a.description, tree: a.tree }, ctx.actor);
    },
  },
  {
    name: 'email_delete_audience',
    description: 'Delete a saved audience by name or id. Refused while another saved audience uses it.',
    input: { audience: z.string().min(1) },
    handler: async (a) => {
      const svc = new AudiencesService();
      const found = (await svc.list()).find((x) => x.id === a.audience || x.name === a.audience);
      if (!found) throw new Error(`no saved audience "${a.audience}"`);
      await svc.remove(found.id);
      return { deleted: found.name };
    },
  },
  {
    name: 'email_list_whatsapp_templates',
    description: 'The WhatsApp templates approved with Meta and registered here: name, shop, category (marketing / utility), wording with {{1}}… fill-ins, how many fill-ins, whether active. A WhatsApp campaign sends one of these. Read only.',
    input: {},
    handler: async () =>
      (await getDb().select().from(whatsappTemplates)).map((t) => ({ id: t.id, name: t.name, shopId: t.brandId, category: t.category, body: t.body, variables: t.variables, active: t.isActive })),
  },
  {
    name: 'email_get_shop_report',
    description: 'Messages, opens, clicks, bounces and the orders and revenue credited to them over the last `days`, split by shop and channel. Orders count under their own recorded shop. Optional kind (manual, weekly_digest, abandoned_cart, …). Read only.',
    input: { days: z.number().int().min(1).max(730).default(30), kind: z.string().optional() },
    handler: (a) => new ReportsService().shopReport(a.days, new Date(), a.kind),
  },
  {
    name: 'email_set_shop_opt_out',
    description:
      "Opt a contact out of one shop's messages on a channel (or back in, opted_out: false, only when the person asked). Their other shops are unaffected; order mail and requested alerts still go. Logged.",
    input: {
      contact_id: z.string().uuid(),
      shop: z.string().min(1),
      channel: z.enum(['email', 'sms', 'whatsapp']).default('email'),
      opted_out: z.boolean().default(true),
      reason: z.string().min(3),
    },
    handler: async (a) => {
      const shop = await shopRef(a.shop);
      if (!shop) throw new Error(`no shop "${a.shop}"`);
      return new MessagingConsentService().setOptOut(a.contact_id, shop.id, a.channel, a.opted_out, 'mcp');
    },
  },
];

/** A WhatsApp template by name or id; undefined when none is given. */
async function templateRef(ref: string | undefined) {
  if (!ref) return undefined;
  const all = await getDb().select().from(whatsappTemplates);
  const t = all.find((x) => x.id === ref || x.name.toLowerCase() === ref.trim().toLowerCase());
  if (!t) throw new Error(`no WhatsApp template "${ref}" (see email_list_whatsapp_templates)`);
  return t;
}

/** A shop by slug, name or id; undefined when none is given. */
async function shopRef(ref: string | undefined) {
  if (!ref) return undefined;
  const r = ref.trim().toLowerCase();
  const shop = (await listBrands()).find((b) => b.channelSlug === r || b.id === r || b.displayName.toLowerCase() === r);
  if (!shop) throw new Error(`no shop "${ref}" (see email_list_shops)`);
  return shop;
}
