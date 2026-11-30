/**
 * The SMS and WhatsApp sender (docs/messaging/SPEC.md phases 4 and 5). Run by
 * the every-minute `sms-send` and `whatsapp-send` jobs, beside the email
 * sender, on the same queue (`email_sends`), each on its own channel's rows.
 * WhatsApp rows carry either a template ({ template: { id }, variables }) or
 * free text ({ text }), which WhatsApp only takes inside the person's
 * 24-hour reply window.
 *
 *  1. Refuses to run when SMS_SEND_MODE is unset — the channel ships off.
 *  2. Takes tokens from its own bucket (settings.sms.rate_per_minute).
 *  3. Leases due rows (FOR UPDATE SKIP LOCKED, not_before pushed 10 minutes
 *     on, as the email sender does).
 *  4. Per row: the SMS gate (consent on SMS, the number, the shop's opt-out,
 *     the shared marketing pause and gap, Sundays, the quiet window). Quiet
 *     hours and Sundays wait; everything else that fails is dropped with its
 *     reason.
 *  5. Modes: `sandbox` sends nothing and records a sandbox id; `allowlist`
 *     sends only to SMS_TEST_ALLOWLIST — every class, stricter than email,
 *     because a text can't be unsent; `live` sends.
 *  6. Twilio 429 / 5xx / network: retried after 1, 4, 16 and 64 minutes.
 *     A number Twilio calls dead (STOP'd, invalid, landline) is marked so,
 *     and the row dropped.
 */
import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { getEnv } from '../../config/env.js';
import { contactAddresses, emailContacts, emailSends, whatsappTemplates } from '../../db/schema/index.js';
import type { EmailSend } from '../email/services/sends.service.js';
import { takeTokens } from '../email/lib/rate-limit.js';
import { getEmailSettings } from '../email/services/settings.service.js';
import { getBrand, shopAtStorefrontUrl } from './brands.service.js';
import { allowlistFor, sendModeFor, type ChannelSendMode } from './channels.js';
import { MessagingConsentService } from './consent.service.js';
import { normalisePhone } from './phone.js';
import { composeSms } from './sms.js';
import { canSendSms } from './sms-gate.js';
import { NUMBER_DEAD_CODES, TwilioError, TwilioSmsTransport, type SmsTransport } from './twilio.js';

const RETRY_MINUTES = [1, 4, 16, 64];
const LEASE_MS = 10 * 60_000;
const MINUTE_MS = 60_000;
const consent = new MessagingConsentService();

export interface SmsProcessResult {
  refused?: 'send_mode_unset';
  sent: number;
  dropped: number;
  retried: number;
  deferred: number;
}

export interface SmsProcessOptions {
  now?: Date;
  limit?: number;
  transport?: SmsTransport;
  /** Defaults to SMS_SEND_MODE. */
  mode?: ChannelSendMode | null;
  /** Only these rows (tests: the queue is shared with other suites). */
  ids?: string[];
  /** sms (default) or whatsapp. */
  channel?: PhoneChannel;
}

export type PhoneChannel = 'sms' | 'whatsapp';

let defaultTransport: SmsTransport | undefined;
export function setSmsTransportForTests(t: SmsTransport | undefined): void {
  defaultTransport = t;
}

/** Each contact's number on a channel: a working one first, else the latest. */
export async function smsNumbers(contactIds: string[], channel: PhoneChannel = 'sms') {
  const out = new Map<string, { address: string; deliverability: (typeof contactAddresses.$inferSelect)['deliverability']; lastInboundAt: Date | null }>();
  for (let i = 0; i < contactIds.length; i += 5000) {
    const rows = await getDb()
      .select({ contactId: contactAddresses.contactId, address: contactAddresses.address, deliverability: contactAddresses.deliverability, lastInboundAt: contactAddresses.lastInboundAt })
      .from(contactAddresses)
      .where(and(eq(contactAddresses.channel, channel), inArray(contactAddresses.contactId, contactIds.slice(i, i + 5000))))
      .orderBy(sql`(${contactAddresses.deliverability} = 'ok') desc`, desc(contactAddresses.isPrimary), desc(contactAddresses.updatedAt));
    for (const r of rows) if (!out.has(r.contactId)) out.set(r.contactId, { address: r.address, deliverability: r.deliverability, lastInboundAt: r.lastInboundAt });
  }
  return out;
}

const onAllowlist = (channel: PhoneChannel, number: string) => allowlistFor(channel).map((n) => normalisePhone(n)).filter(Boolean).includes(number);

/** A WhatsApp row's template and fill-ins, or null for free text. */
async function templateOf(data: Record<string, unknown>) {
  const ref = (data.template as { id?: string } | undefined)?.id;
  if (!ref) return null;
  const [t] = await getDb().select().from(whatsappTemplates).where(eq(whatsappTemplates.id, ref));
  return t ?? undefined;
}

/** The template's wording with its fill-ins, for the record. */
export function fillTemplate(body: string, variables: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_m, n: string) => variables[Number(n) - 1] ?? `{{${n}}}`);
}

export async function processWhatsAppQueue(opts: Omit<SmsProcessOptions, 'channel'> = {}): Promise<SmsProcessResult> {
  return processSmsQueue({ ...opts, channel: 'whatsapp' });
}

export async function processSmsQueue(opts: SmsProcessOptions = {}): Promise<SmsProcessResult> {
  const channel: PhoneChannel = opts.channel ?? 'sms';
  const result: SmsProcessResult = { sent: 0, dropped: 0, retried: 0, deferred: 0 };
  const mode = opts.mode === undefined ? sendModeFor(channel) : opts.mode;
  if (!mode) return { ...result, refused: 'send_mode_unset' };
  const now = opts.now ?? new Date();
  const db = getDb();
  const settings = await getEmailSettings();

  const [{ due } = { due: 0 }] = await db
    .select({ due: sql<number>`count(*)::int` })
    .from(emailSends)
    .where(and(eq(emailSends.status, 'queued'), eq(emailSends.channel, channel), lte(emailSends.notBefore, now), opts.ids ? inArray(emailSends.id, opts.ids) : undefined));
  if (due === 0) return result;
  const limit = Math.min(opts.limit ?? 100, 100);
  const perMinute = channel === 'whatsapp' ? settings.whatsapp.rate_per_minute : settings.sms.rate_per_minute;
  const tokens = await takeTokens(Math.min(due, limit), perMinute * 60, now, channel);
  if (tokens === 0) return result;

  const leased = await db.transaction(async (tx) => {
    const ids = await tx.execute(sql`
      SELECT id FROM email_sends
      WHERE status = 'queued' AND channel = ${channel} AND not_before <= ${now}
        ${opts.ids ? sql`AND id = ANY(${sql.param(opts.ids)}::uuid[])` : sql``}
      ORDER BY not_before, created_at
      LIMIT ${tokens}
      FOR UPDATE SKIP LOCKED`);
    const list = (ids.rows as Array<{ id: string }>).map((r) => r.id);
    if (list.length === 0) return [] as EmailSend[];
    return tx
      .update(emailSends)
      .set({ notBefore: new Date(now.getTime() + LEASE_MS), attempts: sql`${emailSends.attempts} + 1`, updatedAt: now })
      .where(inArray(emailSends.id, list))
      .returning();
  });

  const transport = opts.transport ?? defaultTransport ?? new TwilioSmsTransport();
  const numbers = await smsNumbers([...new Set(leased.map((s) => s.contactId))], channel);
  const env = getEnv();
  const main = await shopAtStorefrontUrl();

  for (const send of leased) {
    const finish = async (patch: Partial<typeof emailSends.$inferInsert>) => {
      await db.update(emailSends).set({ ...patch, updatedAt: new Date() }).where(eq(emailSends.id, send.id));
    };
    const [contact] = await db.select().from(emailContacts).where(eq(emailContacts.id, send.contactId));
    if (!contact) {
      await finish({ status: 'dropped', dropReason: 'no_contact' });
      result.dropped++;
      continue;
    }
    // The contact's working number now (it may have changed since queueing).
    const number = numbers.get(send.contactId) ?? null;
    const data = (send.data ?? {}) as Record<string, unknown>;
    const template = channel === 'whatsapp' ? await templateOf(data) : null;
    if (template === undefined || (template && !template.isActive)) {
      await finish({ status: 'dropped', dropReason: 'render_failed', error: 'the WhatsApp template is missing or switched off' });
      result.dropped++;
      continue;
    }
    const verdict = canSendSms({
      channel,
      template,
      lastInboundAt: number?.lastInboundAt ?? null,
      class: send.class,
      consent: await consent.getStatus(contact.id, channel),
      number,
      optedOutOfBrand: await consent.isOptedOut(contact.id, send.brandId, channel),
      lastMarketingAt: contact.lastMarketingAt,
      now,
      settings,
      checkWindow: true,
    });
    if (!verdict.ok) {
      if (verdict.retryAt) {
        await finish({ notBefore: verdict.retryAt, attempts: send.attempts - 1 });
        result.deferred++;
      } else if (verdict.reason === 'paused') {
        await finish({ notBefore: new Date(now.getTime() + 15 * MINUTE_MS), attempts: send.attempts - 1 });
        result.deferred++;
      } else {
        await finish({ status: 'dropped', dropReason: `${channel}_${verdict.reason}` });
        result.dropped++;
      }
      continue;
    }
    const to = number!.address;
    if (mode === 'allowlist' && !onAllowlist(channel, to)) {
      await finish({ status: 'dropped', dropReason: 'not_in_allowlist', address: to });
      result.dropped++;
      continue;
    }

    const shop = (await getBrand(send.brandId)) ?? main;
    const variables = Array.isArray(data.variables) ? (data.variables as unknown[]).map(String) : [];
    const text = typeof data.text === 'string' ? data.text : '';
    if (!template && !text.trim()) {
      await finish({ status: 'dropped', dropReason: 'render_failed', error: `a ${channel === 'sms' ? 'text' : 'WhatsApp message'} with no text` });
      result.dropped++;
      continue;
    }
    // WhatsApp templates carry their own wording (Meta-approved); free text
    // gets the shop's name like a text, and WhatsApp has its own opt-out.
    const body = template
      ? fillTemplate(template.body, variables)
      : composeSms({ shopName: shop?.displayName ?? 'CleverDeals', text, marketing: channel === 'sms' && send.class === 'marketing' });
    const sender = channel === 'whatsapp' ? (shop?.whatsappSender ?? null) : (shop?.smsSender ?? null);

    try {
      const sid =
        mode === 'sandbox'
          ? `sandbox-${send.id}`
          : (
              await transport.send({
                channel,
                to,
                body,
                sender,
                statusCallback: env.TWILIO_WEBHOOK_URL || undefined,
                ...(template ? { contentSid: template.contentSid, contentVariables: Object.fromEntries(variables.map((v, i) => [String(i + 1), v])) } : {}),
              })
            ).sid;
      const sentAt = new Date();
      await finish({ status: 'sent', sentAt, providerMessageId: sid, address: to, subject: body.slice(0, 200), error: null });
      if (send.class === 'marketing') await db.update(emailContacts).set({ lastMarketingAt: sentAt }).where(eq(emailContacts.id, contact.id));
      result.sent++;
    } catch (err) {
      const tw = err instanceof TwilioError ? err : new TwilioError(String(err), 0, null, true);
      const dead = tw.code ? NUMBER_DEAD_CODES[tw.code] : undefined;
      if (dead) {
        await db
          .update(contactAddresses)
          .set({ deliverability: dead, updatedAt: new Date() })
          .where(and(eq(contactAddresses.channel, channel), eq(contactAddresses.address, to)));
      }
      if (tw.retryable && !dead && send.attempts <= RETRY_MINUTES.length) {
        await finish({ notBefore: new Date(now.getTime() + RETRY_MINUTES[send.attempts - 1]! * MINUTE_MS), error: tw.message });
        result.retried++;
      } else {
        await finish({ status: 'dropped', dropReason: dead ? `${channel}_number_${dead}` : tw.retryable ? 'provider_retries_exhausted' : 'provider_rejected', error: `${tw.code ?? ''} ${tw.message}`.trim() });
        result.dropped++;
      }
    }
  }
  return result;
}
