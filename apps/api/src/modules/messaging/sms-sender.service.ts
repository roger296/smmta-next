/**
 * The SMS sender (docs/messaging/SPEC.md phase 4). Run by the every-minute
 * `sms-send` job, beside the email sender, on the same queue (`email_sends`)
 * but only its `channel = 'sms'` rows.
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
import { contactAddresses, emailContacts, emailSends } from '../../db/schema/index.js';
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
}

let defaultTransport: SmsTransport | undefined;
export function setSmsTransportForTests(t: SmsTransport | undefined): void {
  defaultTransport = t;
}

/** Each contact's SMS number: a working one first, else the latest. */
export async function smsNumbers(contactIds: string[]) {
  const out = new Map<string, { address: string; deliverability: (typeof contactAddresses.$inferSelect)['deliverability'] }>();
  for (let i = 0; i < contactIds.length; i += 5000) {
    const rows = await getDb()
      .select({ contactId: contactAddresses.contactId, address: contactAddresses.address, deliverability: contactAddresses.deliverability })
      .from(contactAddresses)
      .where(and(eq(contactAddresses.channel, 'sms'), inArray(contactAddresses.contactId, contactIds.slice(i, i + 5000))))
      .orderBy(sql`(${contactAddresses.deliverability} = 'ok') desc`, desc(contactAddresses.isPrimary), desc(contactAddresses.updatedAt));
    for (const r of rows) if (!out.has(r.contactId)) out.set(r.contactId, { address: r.address, deliverability: r.deliverability });
  }
  return out;
}

const onAllowlist = (number: string) => allowlistFor('sms').map((n) => normalisePhone(n)).filter(Boolean).includes(number);

export async function processSmsQueue(opts: SmsProcessOptions = {}): Promise<SmsProcessResult> {
  const result: SmsProcessResult = { sent: 0, dropped: 0, retried: 0, deferred: 0 };
  const mode = opts.mode === undefined ? sendModeFor('sms') : opts.mode;
  if (!mode) return { ...result, refused: 'send_mode_unset' };
  const now = opts.now ?? new Date();
  const db = getDb();
  const settings = await getEmailSettings();

  const [{ due } = { due: 0 }] = await db
    .select({ due: sql<number>`count(*)::int` })
    .from(emailSends)
    .where(and(eq(emailSends.status, 'queued'), eq(emailSends.channel, 'sms'), lte(emailSends.notBefore, now), opts.ids ? inArray(emailSends.id, opts.ids) : undefined));
  if (due === 0) return result;
  const limit = Math.min(opts.limit ?? 100, 100);
  const tokens = await takeTokens(Math.min(due, limit), settings.sms.rate_per_minute * 60, now, 'sms');
  if (tokens === 0) return result;

  const leased = await db.transaction(async (tx) => {
    const ids = await tx.execute(sql`
      SELECT id FROM email_sends
      WHERE status = 'queued' AND channel = 'sms' AND not_before <= ${now}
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
  const numbers = await smsNumbers([...new Set(leased.map((s) => s.contactId))]);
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
    const verdict = canSendSms({
      class: send.class,
      consent: await consent.getStatus(contact.id, 'sms'),
      number,
      optedOutOfBrand: await consent.isOptedOut(contact.id, send.brandId, 'sms'),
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
        await finish({ status: 'dropped', dropReason: `sms_${verdict.reason}` });
        result.dropped++;
      }
      continue;
    }
    const to = number!.address;
    if (mode === 'allowlist' && !onAllowlist(to)) {
      await finish({ status: 'dropped', dropReason: 'not_in_allowlist', address: to });
      result.dropped++;
      continue;
    }

    const shop = (await getBrand(send.brandId)) ?? main;
    const text = typeof (send.data as { text?: unknown }).text === 'string' ? ((send.data as { text: string }).text) : '';
    if (!text.trim()) {
      await finish({ status: 'dropped', dropReason: 'render_failed', error: 'an SMS with no text' });
      result.dropped++;
      continue;
    }
    const body = composeSms({ shopName: shop?.displayName ?? 'CleverDeals', text, marketing: send.class === 'marketing' });

    try {
      const sid =
        mode === 'sandbox'
          ? `sandbox-${send.id}`
          : (await transport.send({ to, body, sender: shop?.smsSender ?? null, statusCallback: env.TWILIO_WEBHOOK_URL || undefined })).sid;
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
          .where(and(eq(contactAddresses.channel, 'sms'), eq(contactAddresses.address, to)));
      }
      if (tw.retryable && !dead && send.attempts <= RETRY_MINUTES.length) {
        await finish({ notBefore: new Date(now.getTime() + RETRY_MINUTES[send.attempts - 1]! * MINUTE_MS), error: tw.message });
        result.retried++;
      } else {
        await finish({ status: 'dropped', dropReason: dead ? `sms_number_${dead}` : tw.retryable ? 'provider_retries_exhausted' : 'provider_rejected', error: `${tw.code ?? ''} ${tw.message}`.trim() });
        result.dropped++;
      }
    }
  }
  return result;
}
