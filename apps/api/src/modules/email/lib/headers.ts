/**
 * List-Unsubscribe headers for marketing mail (RFC 2369 + RFC 8058). Gmail
 * and Yahoo require both for bulk senders and call the https URL with
 * `List-Unsubscribe=One-Click` as the POST body. Not used on order-required
 * mail.
 */
import { getEnv } from '../../../config/env.js';
import { storefrontBaseUrl } from './config.js';
import { currentShop } from './shop-scope.js';

/** The shop the mail is from, as the last path segment, so the page can
 *  offer "stop emails from this shop" (docs/messaging/SPEC.md 5.4). */
function shopSuffix(): string {
  const slug = currentShop()?.slug;
  return slug ? `/${encodeURIComponent(slug)}` : '';
}

export function unsubscribeUrl(token: string): string {
  return `${storefrontBaseUrl()}/email/u/${encodeURIComponent(token)}${shopSuffix()}`;
}

export function preferencesUrl(token: string): string {
  return `${storefrontBaseUrl()}/email/preferences/${encodeURIComponent(token)}${shopSuffix()}`;
}

export function marketingHeaders(contact: { unsubscribeToken: string }): Record<string, string> {
  const token = contact.unsubscribeToken;
  const mailto = `mailto:${getEnv().EMAIL_UNSUBSCRIBE_MAILTO}?subject=${encodeURIComponent(token)}`;
  return {
    'List-Unsubscribe': `<${unsubscribeUrl(token)}>, <${mailto}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}
