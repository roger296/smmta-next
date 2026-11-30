/**
 * Audiences as rule trees (docs/messaging/SPEC.md 5.5).
 *
 * A tree is groups — `all` (and), `any` (or), `none` (not) — of rules,
 * nested to any depth. It is validated here and compiled to ONE parameterised
 * SQL condition over `email_contacts`; no SQL text ever comes from a person or
 * from Claude. The channel gate is applied afterwards by the caller, so an
 * audience can only shrink to the people a message may legally reach.
 *
 * The flat segment the email system started with (`interests_any`,
 * `lists_any`, `last_order_within_days`…) still works: `toTree` reads it as an
 * `all` group of the matching rules.
 */
import { eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../config/database.js';
import { messageAudiences } from '../../db/schema/index.js';
import { MATERIALS } from '../email/lib/interests.js';
import { listBrands, type Brand } from './brands.service.js';

const DAY_MS = 86_400_000;
const shopRef = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);
const days = z.number().int().positive().max(36500);
const channel = z.enum(['email', 'sms', 'whatsapp']);
const consentStatus = z.enum(['none', 'transactional_only', 'all', 'never']);

/** Each rule is an object with exactly one of these keys. */
export const RULE_SCHEMAS = {
  /** Bought from the shop(s). `shop` slugs; any of several. */
  customer_of: z.union([
    shopRef,
    z.object({
      shop: shopRef,
      min_orders: z.number().int().positive().optional(),
      min_spend: z.number().positive().optional(),
      ordered_within_days: days.optional(),
      first_order_within_days: days.optional(),
    }).strict(),
  ]),
  /** Any link to the shop: an order, sign-up, back-in-stock request, basket, import. */
  connected_to: shopRef,
  on_list: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  bought: z
    .object({
      product_ids: z.array(z.string().uuid()).optional(),
      group_ids: z.array(z.string().uuid()).optional(),
      category_ids: z.array(z.string().uuid()).optional(),
      material: z.string().optional(),
      shop: shopRef.optional(),
      within_days: days.optional(),
    })
    .strict(),
  /** Decayed interest score at or above the threshold, as today. */
  interested_in: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  last_order: z
    .object({ within_days: days.optional(), older_than_days: days.optional(), shop: z.string().optional() })
    .strict()
    .refine((v) => v.within_days || v.older_than_days, 'give within_days or older_than_days'),
  engaged: z.object({ within_days: days, kind: z.enum(['click', 'open', 'any']).default('any') }).strict(),
  consent: z.object({ channel, status: z.union([consentStatus, z.array(consentStatus).min(1)]) }).strict(),
  has_address: channel,
  received_campaign: z.union([z.string().uuid(), z.array(z.string().uuid()).min(1)]),
  trade: z.boolean(),
  source: z.string().min(1),
  /** Email marketing status (the flat segment's `status`). */
  status: z.enum(['all', 'transactional_only', 'never']),
  contact_ids: z.array(z.string().uuid()),
  /** A saved audience, by id or name. */
  audience: z.string().min(1),
} as const;
export type RuleKey = keyof typeof RULE_SCHEMAS;
export const RULE_KEYS = Object.keys(RULE_SCHEMAS) as RuleKey[];

export type AudienceNode =
  | { all?: AudienceNode[]; any?: AudienceNode[]; none?: AudienceNode[] }
  | { [K in RuleKey]?: z.input<(typeof RULE_SCHEMAS)[K]> };

const GROUP_KEYS = ['all', 'any', 'none'] as const;

export class AudienceRuleError extends Error {}

/** Validate a tree; returns it parsed (defaults applied). Throws
 *  AudienceRuleError naming the problem and where it is. */
export function parseTree(input: unknown, path = 'audience', depth = 0): AudienceNode {
  if (depth > 12) throw new AudienceRuleError(`${path}: nested too deeply`);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AudienceRuleError(`${path}: expected an object`);
  const obj = input as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return { all: [] };
  const groupKeys = keys.filter((k) => (GROUP_KEYS as readonly string[]).includes(k));
  if (groupKeys.length) {
    const extra = keys.filter((k) => !(GROUP_KEYS as readonly string[]).includes(k));
    if (extra.length) throw new AudienceRuleError(`${path}: a group can't also hold ${extra.join(', ')} — put rules inside all / any / none`);
    const out: Record<string, AudienceNode[]> = {};
    for (const g of groupKeys) {
      const list = obj[g];
      if (!Array.isArray(list)) throw new AudienceRuleError(`${path}.${g}: expected a list`);
      out[g] = list.map((n, i) => parseTree(n, `${path}.${g}[${i}]`, depth + 1));
    }
    return out as AudienceNode;
  }
  // A flat segment ({status, lists_any, …}) inside a tree reads as its own
  // `all` group, so a saved campaign segment can be nested as it is.
  if ((keys.length > 1 || !(keys[0]! in RULE_SCHEMAS)) && keys.every((k) => (FLAT_KEYS as readonly string[]).includes(k))) return toTree(obj);
  if (keys.length !== 1) throw new AudienceRuleError(`${path}: a rule has exactly one key (got ${keys.join(', ')}); combine rules with all / any / none`);
  const key = keys[0]! as RuleKey;
  const schema = RULE_SCHEMAS[key];
  if (!schema) throw new AudienceRuleError(`${path}: unknown rule "${keys[0]}" (rules: ${RULE_KEYS.join(', ')})`);
  const parsed = (schema as z.ZodTypeAny).safeParse(obj[key]);
  if (!parsed.success) throw new AudienceRuleError(`${path}.${key}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'value'} ${i.message}`).join('; ')}`);
  return { [key]: parsed.data } as AudienceNode;
}

/** The flat segment keys the email system started with. */
const FLAT_KEYS = [
  'status', 'interests_any', 'interests_all', 'is_trade', 'last_order_within_days', 'last_order_older_than_days',
  'engaged_within_days', 'source', 'lists_any', 'exclude_campaign_ids', 'contact_ids',
] as const;

/** A flat segment as a tree (an `all` group). A tree passes through. */
export function toTree(input: unknown): AudienceNode {
  if (!input || typeof input !== 'object' || Object.keys(input as object).length === 0) return { all: [] };
  const s = input as Record<string, unknown>;
  const keys = Object.keys(s);
  const flat = keys.every((k) => (FLAT_KEYS as readonly string[]).includes(k));
  if (!flat) return parseTree(input);
  const all: AudienceNode[] = [];
  const none: AudienceNode[] = [];
  if (s.status) all.push({ status: s.status as 'all' });
  if (Array.isArray(s.interests_any) && s.interests_any.length) all.push({ interested_in: s.interests_any as string[] });
  if (Array.isArray(s.interests_all)) for (const k of s.interests_all as string[]) all.push({ interested_in: k });
  if (typeof s.is_trade === 'boolean') all.push({ trade: s.is_trade });
  if (s.last_order_within_days) all.push({ last_order: { within_days: s.last_order_within_days as number } });
  if (s.last_order_older_than_days) all.push({ last_order: { older_than_days: s.last_order_older_than_days as number } });
  if (s.engaged_within_days) all.push({ engaged: { within_days: s.engaged_within_days as number, kind: 'any' } });
  if (s.source) all.push({ source: s.source as string });
  if (Array.isArray(s.lists_any) && s.lists_any.length) all.push({ on_list: s.lists_any as string[] });
  if (Array.isArray(s.contact_ids)) all.push({ contact_ids: s.contact_ids as string[] });
  if (Array.isArray(s.exclude_campaign_ids) && s.exclude_campaign_ids.length) none.push({ received_campaign: s.exclude_campaign_ids as string[] });
  return parseTree(none.length ? { all, none } : { all });
}

export interface CompileContext {
  now: Date;
  /** Interest decay (settings). */
  halfLifeDays: number;
  threshold: number;
  /** Saved audiences (ids or names) already being expanded — the one being
   *  saved — so a tree that refers back to them is refused. */
  visiting?: string[];
}

interface Resolved {
  brands: Brand[];
  audiences: Set<string>;
}

const asList = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

async function shopsFor(ref: string | string[], r: Resolved, path: string): Promise<Brand[]> {
  const out: Brand[] = [];
  for (const slug of asList(ref)) {
    const b = r.brands.find((x) => x.channelSlug === slug || x.id === slug || x.displayName.toLowerCase() === slug.toLowerCase());
    if (!b) throw new AudienceRuleError(`${path}: no shop "${slug}" (shops: ${r.brands.map((x) => x.channelSlug).join(', ') || 'none'})`);
    out.push(b);
  }
  return out;
}

const uuidArray = (ids: string[]) => sql`${sql.param(ids)}::uuid[]`;
const textArray = (v: string[]) => sql`${sql.param(v)}::text[]`;

/** Compile a parsed tree to a SQL condition over `email_contacts` (alias c). */
export async function compileTree(tree: AudienceNode, ctx: CompileContext): Promise<SQL> {
  const r: Resolved = { brands: await listBrands(), audiences: new Set(ctx.visiting ?? []) };
  return compileNode(tree, ctx, r, 'audience');
}

async function compileNode(node: AudienceNode, ctx: CompileContext, r: Resolved, path: string): Promise<SQL> {
  const n = node as Record<string, unknown>;
  const groups = GROUP_KEYS.filter((g) => g in n);
  if (groups.length) {
    const parts: SQL[] = [];
    for (const g of groups) {
      const children = n[g] as AudienceNode[];
      const compiled = await Promise.all(children.map((ch, i) => compileNode(ch, ctx, r, `${path}.${g}[${i}]`)));
      if (g === 'all') parts.push(compiled.length ? sql.join(compiled.map((c) => sql`(${c})`), sql` and `) : sql`true`);
      if (g === 'any') parts.push(compiled.length ? sql.join(compiled.map((c) => sql`(${c})`), sql` or `) : sql`false`);
      if (g === 'none') parts.push(compiled.length ? sql`not (${sql.join(compiled.map((c) => sql`(${c})`), sql` or `)})` : sql`true`);
    }
    return sql.join(parts.map((p) => sql`(${p})`), sql` and `);
  }
  const key = Object.keys(n)[0] as RuleKey;
  const v = n[key] as never;
  const at = `${path}.${key}`;
  const since = (d: number) => new Date(ctx.now.getTime() - d * DAY_MS);

  switch (key) {
    case 'customer_of': {
      const opts = (typeof v === 'string' || Array.isArray(v) ? { shop: v } : v) as {
        shop: string | string[];
        min_orders?: number;
        min_spend?: number;
        ordered_within_days?: number;
        first_order_within_days?: number;
      };
      const shops = await shopsFor(opts.shop, r, at);
      const conds: SQL[] = [sql`cb.contact_id = c.id`, sql`cb.is_customer`, sql`cb.brand_id = any(${uuidArray(shops.map((s) => s.id))})`];
      if (opts.min_orders) conds.push(sql`cb.order_count >= ${opts.min_orders}`);
      if (opts.ordered_within_days) conds.push(sql`cb.last_order_at >= ${since(opts.ordered_within_days)}`);
      if (opts.first_order_within_days) conds.push(sql`cb.first_order_at >= ${since(opts.first_order_within_days)}`);
      let q = sql`exists (select 1 from contact_brands cb where ${sql.join(conds, sql` and `)})`;
      if (opts.min_spend) {
        q = sql`(${q} and (select coalesce(sum(o.grand_total::numeric), 0) from customer_orders o join customers cu on cu.id = o.customer_id
          where cu.contact_id = c.id and o.deleted_at is null and o.sales_channel_id = any(${uuidArray(shops.map((s) => s.channelId))})) >= ${opts.min_spend})`;
      }
      return q;
    }
    case 'connected_to': {
      const shops = await shopsFor(v as string | string[], r, at);
      return sql`exists (select 1 from contact_brands cb where cb.contact_id = c.id and cb.brand_id = any(${uuidArray(shops.map((s) => s.id))}))`;
    }
    case 'on_list':
      return sql`c.lists && ${textArray(asList(v as string | string[]))}`;
    case 'bought': {
      const b = v as { product_ids?: string[]; group_ids?: string[]; category_ids?: string[]; material?: string; shop?: string | string[]; within_days?: number };
      const conds: SQL[] = [sql`cu.contact_id = c.id`, sql`o.deleted_at is null`];
      const what: SQL[] = [];
      if (b.product_ids?.length) what.push(sql`p.id = any(${uuidArray(b.product_ids)})`);
      if (b.group_ids?.length) what.push(sql`p.group_id = any(${uuidArray(b.group_ids)})`);
      if (b.category_ids?.length) what.push(sql`p.category_id = any(${uuidArray(b.category_ids)})`);
      if (b.material) {
        const key = b.material.startsWith('material:') ? b.material : `material:${b.material.toLowerCase()}`;
        const m = MATERIALS.find((x) => x.key === key);
        if (!m) throw new AudienceRuleError(`${at}.material: unknown material "${b.material}" (${MATERIALS.map((x) => x.key.slice(9)).join(', ')})`);
        // The same pattern the email system uses, in Postgres regex form.
        const re = m.pattern.source.replace(/\\b/g, '\\y');
        what.push(sql`(coalesce(pg.name, '') || ' ' || p.name) ~* ${re}`);
      }
      if (what.length) conds.push(sql`(${sql.join(what, sql` or `)})`);
      if (b.shop) {
        const shops = await shopsFor(b.shop, r, `${at}.shop`);
        conds.push(sql`o.sales_channel_id = any(${uuidArray(shops.map((s) => s.channelId))})`);
      }
      if (b.within_days) conds.push(sql`o.created_at >= ${since(b.within_days)}`);
      return sql`exists (select 1 from customer_orders o join customers cu on cu.id = o.customer_id
        join order_lines ol on ol.order_id = o.id join products p on p.id = ol.product_id
        left join product_groups pg on pg.id = p.group_id
        where ${sql.join(conds, sql` and `)})`;
    }
    case 'interested_in': {
      // effectiveScore(): score × 0.5^(days / half-life), at or above the threshold.
      const keys = asList(v as string | string[]);
      return sql.join(
        keys.map(
          (k) => sql`(coalesce((c.interests -> ${k} ->> 'score')::float8 * power(0.5::float8,
            greatest(0::float8, extract(epoch from (${ctx.now}::timestamptz - (c.interests -> ${k} ->> 'at')::timestamptz)) / 86400.0) / ${ctx.halfLifeDays}::float8), 0) >= ${ctx.threshold})`,
        ),
        sql` or `,
      );
    }
    case 'last_order': {
      const lo = v as { within_days?: number; older_than_days?: number; shop?: string };
      const col = lo.shop ? sql`(select cb.last_order_at from contact_brands cb where cb.contact_id = c.id and cb.brand_id = ${(await shopsFor(lo.shop, r, at))[0]!.id})` : sql`c.last_order_at`;
      const conds: SQL[] = [];
      if (lo.within_days) conds.push(sql`${col} >= ${since(lo.within_days)}`);
      if (lo.older_than_days) conds.push(sql`${col} < ${since(lo.older_than_days)}`);
      return sql.join(conds, sql` and `);
    }
    case 'engaged': {
      const e = v as { within_days: number; kind: 'click' | 'open' | 'any' };
      const s = since(e.within_days);
      if (e.kind === 'click') return sql`c.last_click_at >= ${s}`;
      if (e.kind === 'open') return sql`c.last_open_at >= ${s}`;
      // As the flat segment: a click or an order.
      return sql`(c.last_click_at >= ${s} or c.last_order_at >= ${s})`;
    }
    case 'consent': {
      const cv = v as { channel: 'email' | 'sms' | 'whatsapp'; status: string | string[] };
      const statuses = asList(cv.status);
      if (cv.channel === 'email') return sql`c.marketing_status::text = any(${textArray(statuses)})`;
      return sql`coalesce((select cc.status::text from contact_channel_consent cc where cc.contact_id = c.id and cc.channel = ${cv.channel}), 'none') = any(${textArray(statuses)})`;
    }
    case 'has_address':
      return sql`exists (select 1 from contact_addresses ca where ca.contact_id = c.id and ca.channel = ${v as string} and ca.deliverability = 'ok')`;
    case 'received_campaign':
      return sql`exists (select 1 from email_sends es where es.contact_id = c.id and es.campaign_id = any(${uuidArray(asList(v as string | string[]))}))`;
    case 'trade':
      return sql`c.is_trade = ${v as boolean}`;
    case 'source':
      return sql`c.consent_source = ${v as string}`;
    case 'status':
      return sql`c.marketing_status = ${v as string}`;
    case 'contact_ids': {
      const ids = v as string[];
      return ids.length ? sql`c.id = any(${uuidArray(ids)})` : sql`false`;
    }
    case 'audience': {
      const ref = v as string;
      if (r.audiences.has(ref)) throw new AudienceRuleError(`${at}: saved audience "${ref}" refers to itself`);
      const saved = await findSavedAudience(ref);
      if (!saved) throw new AudienceRuleError(`${at}: no saved audience "${ref}"`);
      if (r.audiences.has(saved.id) || r.audiences.has(saved.name)) throw new AudienceRuleError(`${at}: saved audience "${saved.name}" refers to itself`);
      r.audiences.add(saved.id).add(saved.name);
      const inner = await compileNode(parseTree(saved.tree, `${at}(${saved.name})`), ctx, r, `${at}(${saved.name})`);
      r.audiences.delete(saved.id);
      r.audiences.delete(saved.name);
      return inner;
    }
  }
  throw new AudienceRuleError(`${at}: unknown rule`);
}

export async function findSavedAudience(ref: string) {
  const db = getDb();
  const byId = /^[0-9a-f-]{36}$/i.test(ref) ? (await db.select().from(messageAudiences).where(eq(messageAudiences.id, ref)))[0] : undefined;
  return byId ?? (await db.select().from(messageAudiences).where(eq(messageAudiences.name, ref)))[0];
}

/** One line per rule, for previews and the admin: "customer of filament-store
 *  AND NOT connected to wine-shop". */
export function describeTree(node: AudienceNode): string {
  const n = node as Record<string, unknown>;
  const groups = GROUP_KEYS.filter((g) => g in n);
  if (groups.length) {
    const parts: string[] = [];
    for (const g of groups) {
      const items = (n[g] as AudienceNode[]).map(describeTree);
      if (!items.length) continue;
      if (g === 'all') parts.push(items.length > 1 ? `(${items.join(' AND ')})` : items[0]!);
      if (g === 'any') parts.push(items.length > 1 ? `(${items.join(' OR ')})` : items[0]!);
      if (g === 'none') parts.push(`NOT ${items.length > 1 ? `(${items.join(' OR ')})` : items[0]!}`);
    }
    return parts.join(' AND ') || 'everyone';
  }
  const key = Object.keys(n)[0]!;
  const v = n[key];
  const show = (x: unknown) => (Array.isArray(x) ? x.join(' or ') : typeof x === 'object' && x ? JSON.stringify(x) : String(x));
  return `${key.replace(/_/g, ' ')} ${show(v)}`;
}
