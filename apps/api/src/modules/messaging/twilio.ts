/**
 * Twilio for SMS (docs/messaging/SPEC.md section 8, D4). The only code that
 * talks to Twilio's REST API; no SDK, just the Messages endpoint and the
 * webhook signature. Credentials come from the env (TWILIO_ACCOUNT_SID,
 * TWILIO_AUTH_TOKEN) and never touch the database.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getEnv } from '../../config/env.js';

export interface SmsMessage {
  /** sms (default) or whatsapp: the same API, `whatsapp:` addresses. */
  channel?: 'sms' | 'whatsapp';
  to: string;
  /** The text; ignored when a WhatsApp template (contentSid) is sent. */
  body: string;
  /** A WhatsApp template's Content SID (HX…) and its fill-ins. */
  contentSid?: string;
  contentVariables?: Record<string, string>;
  /** A Messaging Service SID (MG…) or a sending number / alphanumeric ID. */
  sender?: string | null;
  statusCallback?: string;
}

export interface SmsTransport {
  send(m: SmsMessage): Promise<{ sid: string }>;
}

/** Twilio refused or failed. `retryable` when trying again later may work. */
export class TwilioError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'TwilioError';
  }
}

/** Twilio error codes that mean the number itself won't take messages. */
export const NUMBER_DEAD_CODES: Record<number, 'blocked' | 'invalid'> = {
  63003: 'invalid', // WhatsApp: the number can't receive WhatsApp messages
  63024: 'invalid', // WhatsApp: not a WhatsApp user
  21610: 'blocked', // the recipient replied STOP
  21211: 'invalid', // not a valid phone number
  21614: 'invalid', // not a mobile number
  30003: 'invalid', // unreachable handset
  30005: 'invalid', // unknown destination
  30006: 'invalid', // landline or unreachable carrier
};

export function twilioConfigured(): boolean {
  const env = getEnv();
  return Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);
}

export class TwilioSmsTransport implements SmsTransport {
  async send(m: SmsMessage): Promise<{ sid: string }> {
    const env = getEnv();
    if (!twilioConfigured()) throw new TwilioError('TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN are not set', 0, null, false);
    const wa = m.channel === 'whatsapp';
    const addr = (n: string) => (wa && !n.startsWith('whatsapp:') ? `whatsapp:${n}` : n);
    const form = new URLSearchParams({ To: addr(m.to) });
    if (m.contentSid) {
      form.set('ContentSid', m.contentSid);
      if (m.contentVariables && Object.keys(m.contentVariables).length) form.set('ContentVariables', JSON.stringify(m.contentVariables));
    } else form.set('Body', m.body);
    if (m.sender?.startsWith('MG')) form.set('MessagingServiceSid', m.sender);
    else if (m.sender) form.set('From', addr(m.sender));
    else throw new TwilioError(`this shop has no ${wa ? 'WhatsApp' : 'SMS'} sender set up`, 0, null, false);
    if (m.statusCallback) form.set('StatusCallback', m.statusCallback);
    const url = `${env.TWILIO_API_BASE_URL.replace(/\/+$/, '')}/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}/Messages.json`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new TwilioError(`Twilio unreachable: ${err instanceof Error ? err.message : String(err)}`, 0, null, true);
    }
    const body = (await res.json().catch(() => ({}))) as { sid?: string; code?: number; message?: string };
    if (!res.ok || !body.sid) {
      const retryable = res.status === 429 || res.status >= 500;
      throw new TwilioError(body.message ?? `Twilio answered ${res.status}`, res.status, body.code ?? null, retryable);
    }
    return { sid: body.sid };
  }
}

/** Twilio's request signature: HMAC-SHA1 over the full URL followed by each
 *  POST parameter name and value, sorted by name; base64. */
export function twilioSignature(url: string, params: Record<string, string>, authToken: string): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function verifyTwilioSignature(url: string, params: Record<string, string>, signature: string | undefined, authToken: string): boolean {
  if (!signature || !authToken) return false;
  const expected = Buffer.from(twilioSignature(url, params, authToken));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
