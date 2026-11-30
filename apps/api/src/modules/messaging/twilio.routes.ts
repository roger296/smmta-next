/**
 * POST /api/webhooks/twilio (and /api/v1/webhooks/twilio) — what Twilio tells
 * us about texts (docs/messaging/SPEC.md section 8). Every request must carry
 * a valid X-Twilio-Signature for TWILIO_WEBHOOK_URL (or the URL as received).
 *
 *  - Status callbacks (MessageSid + MessageStatus): the send row moves to
 *    delivered, or bounced on undelivered / failed; a number Twilio calls
 *    dead is marked so. Each status is stored once in email_events
 *    (channel = 'sms').
 *  - Incoming texts: STOP and the other opt-out words withdraw SMS marketing
 *    consent (logged as `sms_keyword`) and mark the number blocked, as Twilio
 *    itself now refuses to text it. START restores delivery but not
 *    marketing consent: that takes a fresh opt-in. Anything else is ignored.
 *
 * WhatsApp messages arrive at the same address, from `whatsapp:+44…`. Any
 * message from a person opens their 24-hour reply window (free text is
 * allowed until it closes); STOP / START work as for texts, on WhatsApp's
 * consent and number.
 *
 * The answer is always an empty TwiML response, so Twilio sends no reply of
 * its own beyond its standard STOP / START confirmations.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { getEnv } from '../../config/env.js';
import { contactAddresses, emailEvents, emailSends } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { MessagingConsentService } from './consent.service.js';
import { normalisePhone } from './phone.js';
import { keywordOf } from './sms.js';
import { NUMBER_DEAD_CODES, verifyTwilioSignature } from './twilio.js';

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
const consent = new MessagingConsentService();

/** The URL Twilio signed: the configured one, else as this request arrived. */
function signedUrl(request: FastifyRequest): string {
  const configured = getEnv().TWILIO_WEBHOOK_URL;
  if (configured) return configured;
  const proto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ?? request.protocol;
  const host = (request.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() ?? request.headers.host;
  return `${proto}://${host}${request.url}`;
}

function paramsOf(body: unknown): Record<string, string> {
  if (body instanceof URLSearchParams) return Object.fromEntries(body.entries());
  if (typeof body === 'string') return Object.fromEntries(new URLSearchParams(body).entries());
  if (body && typeof body === 'object') return Object.fromEntries(Object.entries(body as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  return {};
}

export async function handleStatus(p: Record<string, string>): Promise<void> {
  const db = getDb();
  const sid = p.MessageSid ?? p.SmsSid;
  const status = (p.MessageStatus ?? p.SmsStatus ?? '').toLowerCase();
  if (!sid || !status) return;
  const [send] = await db.select().from(emailSends).where(and(eq(emailSends.providerMessageId, sid), inArray(emailSends.channel, ['sms', 'whatsapp'])));
  const channel = send?.channel === 'whatsapp' || (p.To ?? '').startsWith('whatsapp:') ? 'whatsapp' : 'sms';
  const inserted = await db
    .insert(emailEvents)
    .values({ companyId: getSingletonCompanyId(), sendId: send?.id ?? null, sgEventId: `twilio:${sid}:${status}`, event: status, channel, payload: { ...p }, occurredAt: new Date() })
    .onConflictDoNothing()
    .returning({ id: emailEvents.id });
  if (!send || inserted.length === 0) return;
  if (status === 'delivered') {
    await db.update(emailSends).set({ status: 'delivered', deliveredAt: new Date(), updatedAt: new Date() }).where(eq(emailSends.id, send.id));
  } else if (status === 'undelivered' || status === 'failed') {
    const code = Number(p.ErrorCode);
    await db.update(emailSends).set({ status: 'bounced', error: p.ErrorCode ? `Twilio ${p.ErrorCode}` : status, updatedAt: new Date() }).where(eq(emailSends.id, send.id));
    const dead = NUMBER_DEAD_CODES[code];
    if (dead && send.address) {
      await db.update(contactAddresses).set({ deliverability: dead, updatedAt: new Date() }).where(and(eq(contactAddresses.channel, channel), eq(contactAddresses.address, send.address)));
    }
  }
}

export async function handleIncoming(p: Record<string, string>): Promise<'stop' | 'start' | null> {
  const channel = (p.From ?? '').startsWith('whatsapp:') ? 'whatsapp' : 'sms';
  const keyword = keywordOf(p.Body);
  const from = normalisePhone((p.From ?? '').replace(/^whatsapp:/, ''));
  if (!from) return null;
  const db = getDb();
  // WhatsApp: any message opens the person's 24-hour reply window.
  if (channel === 'whatsapp') {
    await db.update(contactAddresses).set({ lastInboundAt: new Date(), updatedAt: new Date() }).where(and(eq(contactAddresses.channel, 'whatsapp'), eq(contactAddresses.address, from)));
  }
  if (!keyword) return null;
  const [row] = await db.select().from(contactAddresses).where(and(eq(contactAddresses.channel, channel), eq(contactAddresses.address, from)));
  // Recorded whoever it is, so the reply is on file even for an unknown number.
  await db
    .insert(emailEvents)
    .values({ companyId: getSingletonCompanyId(), sendId: null, sgEventId: `twilio:${p.MessageSid ?? p.SmsSid ?? `${from}:${Date.now()}`}:${keyword}`, event: `${channel}_${keyword}`, channel, payload: { keyword, contactId: row?.contactId ?? null }, occurredAt: new Date() })
    .onConflictDoNothing();
  if (!row) return keyword;
  if (keyword === 'stop') {
    await db.update(contactAddresses).set({ deliverability: 'blocked', updatedAt: new Date() }).where(eq(contactAddresses.id, row.id));
    if ((await consent.getStatus(row.contactId, channel)) === 'all') {
      await consent.setStatus(row.contactId, channel, 'transactional_only', { source: `${channel}_keyword`, actor: 'person', evidence: { keyword: p.Body?.trim().slice(0, 20) } });
    }
  } else if (row.deliverability === 'blocked') {
    await db.update(contactAddresses).set({ deliverability: 'ok', updatedAt: new Date() }).where(eq(contactAddresses.id, row.id));
  }
  return keyword;
}

export async function twilioWebhookRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, new URLSearchParams(body as string)));

  app.post('/webhooks/twilio', async (request, reply) => {
    const token = getEnv().TWILIO_AUTH_TOKEN;
    if (!token) return reply.status(503).send({ success: false, error: 'Twilio is not set up' });
    const params = paramsOf(request.body);
    if (!verifyTwilioSignature(signedUrl(request), params, request.headers['x-twilio-signature'] as string | undefined, token)) {
      return reply.status(401).send({ success: false, error: 'invalid signature' });
    }
    if (params.MessageStatus && !params.Body) await handleStatus(params);
    else if (params.Body !== undefined) await handleIncoming(params);
    return reply.header('content-type', 'text/xml').send(EMPTY_TWIML);
  });
}
