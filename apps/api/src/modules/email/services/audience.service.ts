/**
 * Audiences (runbook section 8 step 1). A segment is a small JSON definition;
 * `buildAudience` turns it into contact ids that would pass the gate for the
 * given class and kind, and `previewSegment` gives the count and ten
 * samples. Structural filters run in SQL; interests (which decay) and the
 * gate run in code over the candidates, in one pass with one query for the
 * engagement history.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { getDb } from '../../../config/database.js';
import { contactBrandOptouts, contactChannelConsent, emailContacts, type EmailClass, type MessageConsentStatus } from '../../../db/schema/index.js';
import { canSendSms } from '../../messaging/sms-gate.js';
import { smsNumbers } from '../../messaging/sms-sender.service.js';
import { compileTree, describeTree, toTree } from '../../messaging/audience-rules.js';
import { canSend } from '../lib/gate.js';
import type { InterestPolicy } from '../lib/interests.js';
import { maskEmail } from '../lib/normalise.js';
import type { EmailSettings } from '../lib/settings-defaults.js';
import type { Contact } from './contacts.service.js';
import { getEmailSettings } from './settings.service.js';

/**
 * A segment is either the flat object the email system started with or an
 * audience rule tree (docs/messaging/SPEC.md 5.5); both are validated by
 * the rule compiler, which reads a flat segment as an `all` group.
 */
export const segmentSchema = z.record(z.unknown()).superRefine((v, ctx) => {
  try {
    toTree(v);
  } catch (err) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: err instanceof Error ? err.message : String(err) });
  }
});
export type Segment = Record<string, unknown>;


export interface AudienceOptions {
  class: EmailClass;
  kind: string;
  now?: Date;
  overrideGap?: boolean;
  settings?: EmailSettings;
  /** The shop it is sent as: its opt-outs are held back. */
  brandId?: string | null;
  /** email (default), sms or whatsapp: each has its own consent and gate. */
  channel?: 'email' | 'sms' | 'whatsapp';
  /** WhatsApp: the template's category (marketing needs a marketing one). */
  template?: { category: string } | null;
}

export function policyFrom(s: EmailSettings): InterestPolicy {
  return {
    halfLifeDays: s.interest_decay.half_life_days,
    orderPoints: s.interest_decay.order_points,
    clickPoints: s.interest_decay.click_points,
    threshold: s.interest_decay.interested_threshold,
  };
}

/** The contacts matching the segment, before the gate. Every rule —
 *  including decayed interests — runs in one SQL query. */
export async function segmentContacts(segmentIn: unknown, now = new Date(), settingsIn?: EmailSettings): Promise<Contact[]> {
  const settings = settingsIn ?? (await getEmailSettings());
  const policy = policyFrom(settings);
  const condition = await compileTree(toTree(segmentIn ?? {}), { now, halfLifeDays: policy.halfLifeDays, threshold: policy.threshold });
  const c = alias(emailContacts, 'c');
  return getDb().select().from(c).where(condition).orderBy(c.createdAt);
}

/** Unengaged-marketing streaks for many contacts in one query. */
export async function unengagedStreaks(contactIds: string[], limit: number): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (contactIds.length === 0) return out;
  for (let i = 0; i < contactIds.length; i += 5000) {
    const chunk = contactIds.slice(i, i + 5000);
    const res = await getDb().execute(sql`
      select s.contact_id, s.first_click_at, s.sent_at, c.last_order_at
      from (
        select contact_id, first_click_at, sent_at,
               row_number() over (partition by contact_id order by sent_at desc) as rn
        from email_sends
        where class = 'marketing' and sent_at is not null and contact_id in ${chunk}
      ) s join email_contacts c on c.id = s.contact_id
      where s.rn <= ${limit}
      order by s.contact_id, s.sent_at desc`);
    let current = '';
    let stopped = false;
    for (const r of res.rows as Array<{ contact_id: string; first_click_at: Date | null; sent_at: Date; last_order_at: Date | null }>) {
      if (r.contact_id !== current) {
        current = r.contact_id;
        stopped = false;
        out.set(current, 0);
      }
      if (stopped) continue;
      const orderedAfter = r.last_order_at && new Date(r.last_order_at) > new Date(r.sent_at);
      if (r.first_click_at || orderedAfter) stopped = true;
      else out.set(current, (out.get(current) ?? 0) + 1);
    }
  }
  return out;
}

/** Contacts opted out of a shop on email, among these. */
async function optedOutOf(brandId: string | null | undefined, contactIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!brandId || contactIds.length === 0) return out;
  for (let i = 0; i < contactIds.length; i += 5000) {
    const rows = await getDb()
      .select({ id: contactBrandOptouts.contactId })
      .from(contactBrandOptouts)
      .where(and(eq(contactBrandOptouts.brandId, brandId), eq(contactBrandOptouts.channel, 'email'), inArray(contactBrandOptouts.contactId, contactIds.slice(i, i + 5000))));
    for (const r of rows) out.add(r.id);
  }
  return out;
}

/** Every candidate with the SMS gate's verdict (docs/messaging phase 4). */
async function judgeSms(candidates: Contact[], opts: AudienceOptions, now: Date, settings: EmailSettings) {
  const channel = opts.channel === 'whatsapp' ? 'whatsapp' : 'sms';
  const ids = candidates.map((c) => c.id);
  const numbers = await smsNumbers(ids, channel);
  const consent = new Map<string, MessageConsentStatus>();
  const optedOut = new Set<string>();
  for (let i = 0; i < ids.length; i += 5000) {
    const chunk = ids.slice(i, i + 5000);
    for (const r of await getDb().select().from(contactChannelConsent).where(and(eq(contactChannelConsent.channel, channel), inArray(contactChannelConsent.contactId, chunk)))) {
      consent.set(r.contactId, r.status);
    }
    if (opts.brandId) {
      const rows = await getDb()
        .select({ id: contactBrandOptouts.contactId })
        .from(contactBrandOptouts)
        .where(and(eq(contactBrandOptouts.brandId, opts.brandId), eq(contactBrandOptouts.channel, channel), inArray(contactBrandOptouts.contactId, chunk)));
      for (const r of rows) optedOut.add(r.id);
    }
  }
  return candidates.map((c) => ({
    contact: c,
    verdict: canSendSms({
      channel,
      // A campaign always sends a template on WhatsApp; the window doesn't matter.
      template: channel === 'whatsapp' ? (opts.template ?? null) : null,
      lastInboundAt: numbers.get(c.id)?.lastInboundAt ?? null,
      class: opts.class,
      consent: consent.get(c.id) ?? 'none',
      number: numbers.get(c.id) ?? null,
      optedOutOfBrand: optedOut.has(c.id),
      lastMarketingAt: c.lastMarketingAt,
      now,
      settings,
    }) as { ok: true } | { ok: false; reason: string },
  }));
}

/** Every candidate with the gate's verdict for this message. */
async function judge(segmentIn: unknown, opts: AudienceOptions) {
  const now = opts.now ?? new Date();
  const settings = opts.settings ?? (await getEmailSettings());
  const candidates = await segmentContacts(segmentIn, now, settings);
  if (opts.channel === 'sms' || opts.channel === 'whatsapp') return judgeSms(candidates, opts, now, settings);
  const ids = candidates.map((c) => c.id);
  const streaks = opts.class === 'marketing' ? await unengagedStreaks(ids, settings.unengaged_limit) : new Map();
  const optedOut = await optedOutOf(opts.brandId, ids);
  return candidates.map((c) => ({
    contact: c,
    verdict: canSend(c, {
      class: opts.class,
      kind: opts.kind,
      now,
      settings,
      overrideGap: opts.overrideGap,
      unengagedStreak: streaks.get(c.id) ?? 0,
      optedOutOfBrand: optedOut.has(c.id),
    }),
  }));
}

/** The contacts in the segment that the gate would let this email reach. */
export async function buildAudience(segmentIn: unknown, opts: AudienceOptions): Promise<Contact[]> {
  return (await judge(segmentIn, opts)).filter((j) => j.verdict.ok).map((j) => j.contact);
}

export interface SegmentPreview {
  /** After the gate: who the message would reach. */
  count: number;
  /** Before the gate: everyone the rules match. */
  matched: number;
  /** Why the others are left out, e.g. { transactional_only: 120, gap: 14 }. */
  excluded: Record<string, number>;
  /** The rules in words. */
  description: string;
  samples: Array<{ id: string; email: string; marketingStatus: string; isTrade: boolean }>;
}

export async function previewSegment(segmentIn: unknown, opts: AudienceOptions): Promise<SegmentPreview> {
  const judged = await judge(segmentIn, opts);
  const included = judged.filter((j) => j.verdict.ok).map((j) => j.contact);
  const excluded: Record<string, number> = {};
  for (const j of judged) if (!j.verdict.ok) excluded[j.verdict.reason] = (excluded[j.verdict.reason] ?? 0) + 1;
  return {
    count: included.length,
    matched: judged.length,
    excluded,
    description: capitalise(describeTree(toTree(segmentIn ?? {}))),
    samples: included.slice(0, 10).map((c) => ({ id: c.id, email: maskEmail(c.email), marketingStatus: c.marketingStatus, isTrade: c.isTrade })),
  };
}

const capitalise = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
