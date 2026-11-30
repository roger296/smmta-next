/**
 * The message channels and their go-live switches (docs/messaging/SPEC.md
 * section 7). Each channel has its own mode — EMAIL_SEND_MODE,
 * SMS_SEND_MODE, WHATSAPP_SEND_MODE — and its own test allowlist. Unset
 * means that channel sends nothing; only a person sets `live`.
 */
import { getEnv } from '../../config/env.js';
import type { MessageChannel } from '../../db/schema/index.js';

export const MESSAGE_CHANNELS = ['email', 'sms', 'whatsapp'] as const satisfies readonly MessageChannel[];
export type { MessageChannel };
export type ChannelSendMode = 'sandbox' | 'allowlist' | 'live';

export function sendModeFor(channel: MessageChannel): ChannelSendMode | null {
  const env = getEnv();
  if (channel === 'email') return env.EMAIL_SEND_MODE ?? null;
  if (channel === 'sms') return env.SMS_SEND_MODE ?? null;
  return env.WHATSAPP_SEND_MODE ?? null;
}

/** Test addresses for a channel's `allowlist` mode: lower-case emails, or
 *  phone numbers as written in the env (compared after normalising). */
export function allowlistFor(channel: MessageChannel): string[] {
  const env = getEnv();
  const raw = channel === 'email' ? env.EMAIL_TEST_ALLOWLIST : channel === 'sms' ? env.SMS_TEST_ALLOWLIST : env.WHATSAPP_TEST_ALLOWLIST;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (channel === 'email' ? s.toLowerCase() : s));
}

/** Every channel's mode, for the admin banner and the MCP overview. */
export function channelModes(): Record<MessageChannel, ChannelSendMode | 'off'> {
  return {
    email: sendModeFor('email') ?? 'off',
    sms: sendModeFor('sms') ?? 'off',
    whatsapp: sendModeFor('whatsapp') ?? 'off',
  };
}
