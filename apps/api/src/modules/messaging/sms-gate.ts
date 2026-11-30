/**
 * The gate for SMS (docs/messaging/SPEC.md 4.4, 5.1). Same shape as the
 * email gate, with SMS's own consent (contact_channel_consent) and rules:
 *
 *                     | all | transactional_only | none | never
 *   order_required    | yes | yes                | yes  | no
 *   requested_service | yes | yes                | no   | no
 *   service           | yes | yes                | no   | no
 *   marketing         | yes | no                 | no   | no
 *
 * `none` is D5's "number from a delivery address, no consent": an order text
 * only. Then: a working number, the shop's opt-out, and for marketing the
 * shared pause and gap (one marketing message per gap across every channel)
 * and no marketing on Sundays. Every text waits for the quiet window
 * (09:00–20:00 UK by default) — a deferral, never a drop.
 *
 * WhatsApp (phase 5) uses the same table and rules, on its own consent and
 * number, plus WhatsApp's own: marketing only as an approved `marketing`
 * template, and free text only inside the person's 24-hour reply window.
 */
import type { EmailClass } from '../../db/schema/index.js';
import type { AddressDeliverability, MessageConsentStatus } from '../../db/schema/index.js';
import { inSendWindow, nextWindowOpening } from '../email/lib/gate.js';
import type { EmailSettings } from '../email/lib/settings-defaults.js';

export type SmsGateReason =
  | 'no_consent'
  | 'transactional_only'
  | 'never'
  | 'no_number'
  | 'number_blocked'
  | 'number_invalid'
  | 'brand_opt_out'
  | 'paused'
  | 'gap'
  | 'sunday'
  | 'quiet_hours'
  | 'outside_24h_window'
  | 'needs_marketing_template';

export type SmsGateResult = { ok: true } | { ok: false; reason: SmsGateReason; retryAt?: Date };

const ALLOWED: Record<EmailClass, readonly MessageConsentStatus[]> = {
  order_required: ['all', 'transactional_only', 'none'],
  requested_service: ['all', 'transactional_only'],
  service: ['all', 'transactional_only'],
  marketing: ['all'],
};

export interface SmsGateInput {
  /** sms (default) or whatsapp. */
  channel?: 'sms' | 'whatsapp';
  /** WhatsApp: the approved template being sent, if any. */
  template?: { category: string } | null;
  /** WhatsApp: when the person last messaged us (opens a 24-hour window). */
  lastInboundAt?: Date | null;
  class: EmailClass;
  consent: MessageConsentStatus;
  number: { address: string; deliverability: AddressDeliverability } | null;
  optedOutOfBrand: boolean;
  lastMarketingAt: Date | null;
  now: Date;
  settings: Pick<EmailSettings, 'marketing_paused' | 'marketing_min_gap_days' | 'marketing_floor_hours' | 'sms'>;
  /** The quiet window applies when sending, not when planning. */
  checkWindow?: boolean;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export function quietWindow(s: Pick<EmailSettings, 'sms'>) {
  return { start: s.sms.quiet_start, end: s.sms.quiet_end, timezone: s.sms.timezone };
}

function ukWeekday(now: Date, timezone: string): number {
  const name = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short' }).format(now);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(name);
}

export function canSendSms(input: SmsGateInput): SmsGateResult {
  const { settings, now } = input;
  if (!ALLOWED[input.class].includes(input.consent)) {
    const reason: SmsGateReason = input.consent === 'never' ? 'never' : input.consent === 'none' ? 'no_consent' : 'transactional_only';
    return { ok: false, reason };
  }
  if (!input.number) return { ok: false, reason: 'no_number' };
  if (input.number.deliverability === 'blocked') return { ok: false, reason: 'number_blocked' };
  if (input.number.deliverability !== 'ok' && input.class !== 'order_required') return { ok: false, reason: 'number_invalid' };
  if (input.optedOutOfBrand && (input.class === 'marketing' || input.class === 'service')) return { ok: false, reason: 'brand_opt_out' };

  if (input.channel === 'whatsapp') {
    // Marketing only as an approved marketing template; anything else
    // outside the person's 24-hour reply window only as a template too.
    if (input.class === 'marketing' && input.template?.category !== 'marketing') return { ok: false, reason: 'needs_marketing_template' };
    const windowOpen = input.lastInboundAt && now.getTime() - input.lastInboundAt.getTime() < 24 * HOUR_MS;
    if (!input.template && !windowOpen) return { ok: false, reason: 'outside_24h_window' };
  }

  if (input.class === 'marketing') {
    if (settings.marketing_paused) return { ok: false, reason: 'paused' };
    if (input.lastMarketingAt) {
      const since = now.getTime() - input.lastMarketingAt.getTime();
      if (since < settings.marketing_floor_hours * HOUR_MS || since < settings.marketing_min_gap_days * DAY_MS) return { ok: false, reason: 'gap' };
    }
    if (settings.sms.no_marketing_sunday && ukWeekday(now, settings.sms.timezone) === 0) {
      return { ok: false, reason: 'sunday', retryAt: nextMonday(now, settings) };
    }
  }
  if (input.checkWindow && !inSendWindow(now, quietWindow(settings))) {
    return { ok: false, reason: 'quiet_hours', retryAt: nextWindowOpening(now, quietWindow(settings)) };
  }
  return { ok: true };
}

/** The first moment inside the quiet window on the next non-Sunday. */
function nextMonday(now: Date, settings: Pick<EmailSettings, 'sms'>): Date {
  let t = new Date(now.getTime());
  for (let i = 0; i < 3 && ukWeekday(t, settings.sms.timezone) === 0; i++) t = new Date(t.getTime() + 12 * HOUR_MS);
  return nextWindowOpening(t, quietWindow(settings));
}
