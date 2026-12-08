/**
 * Verifying eBay's notifications (docs/ebay/SPEC.md § Notifications).
 *
 * The `X-EBAY-SIGNATURE` header is base64-encoded JSON:
 *   { "alg": "ecdsa", "kid": "<public key id>", "signature": "<base64 DER>", "digest": "SHA1" }
 * The public key is fetched by its id from the Notification API and cached
 * for an hour, as eBay recommends. The signature covers the request body
 * exactly as sent, so the route keeps the raw body.
 *
 * The challenge reply (one-off, when the endpoint is registered) is the
 * SHA-256 hex digest of challengeCode + verificationToken + endpoint, in that
 * order.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { getEbay, EbayHttpError, type EbayPublicKey } from '../../integrations/ebay/index.js';
import { getEbayTokens } from './token.service.js';

export const PUBLIC_KEY_TTL_MS = 60 * 60_000;

export function challengeResponse(challengeCode: string, verificationToken: string, endpoint: string): string {
  return createHash('sha256').update(challengeCode).update(verificationToken).update(endpoint).digest('hex');
}

export interface SignatureHeader {
  alg: string;
  kid: string;
  signature: string;
  digest: string;
}

export function parseSignatureHeader(header: string | undefined): SignatureHeader | null {
  if (!header) return null;
  try {
    const parsed = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as Partial<SignatureHeader>;
    if (!parsed.kid || !parsed.signature) return null;
    return { alg: parsed.alg ?? 'ecdsa', kid: parsed.kid, signature: parsed.signature, digest: parsed.digest ?? 'SHA1' };
  } catch {
    return null;
  }
}

/** eBay serves the key as one line between the PEM markers; Node wants it wrapped. */
export function normalisePem(key: string): string {
  const body = key.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----\n`;
}

const cache = new Map<string, { key: EbayPublicKey; fetchedAt: number }>();

/** The public key for a key id: from the cache if younger than an hour, else from eBay. */
export async function publicKeyFor(kid: string): Promise<EbayPublicKey | null> {
  const hit = cache.get(kid);
  if (hit && Date.now() - hit.fetchedAt < PUBLIC_KEY_TTL_MS) return hit.key;
  try {
    const key = await getEbay(getEbayTokens()).orders.getPublicKey({ accountId: '' }, kid);
    cache.set(kid, { key, fetchedAt: Date.now() });
    return key;
  } catch (err) {
    if (err instanceof EbayHttpError && (err.status === 404 || err.status === 400)) return null;
    throw err;
  }
}

export function resetPublicKeyCacheForTests(): void {
  cache.clear();
}

export type SignatureCheck = { ok: true; kid: string } | { ok: false; reason: string };

export async function verifyNotification(rawBody: string, header: string | undefined): Promise<SignatureCheck> {
  const sig = parseSignatureHeader(header);
  if (!sig) return { ok: false, reason: 'missing or unreadable signature header' };
  const key = await publicKeyFor(sig.kid);
  if (!key) return { ok: false, reason: `unknown public key ${sig.kid}` };
  const digest = (key.digest || sig.digest || 'SHA1').toLowerCase().replace('-', '');
  try {
    const ok = cryptoVerify(digest, Buffer.from(rawBody, 'utf8'), { key: createPublicKey(normalisePem(key.key)), dsaEncoding: 'der' }, Buffer.from(sig.signature, 'base64'));
    return ok ? { ok: true, kid: sig.kid } : { ok: false, reason: 'signature does not match' };
  } catch (err) {
    return { ok: false, reason: `signature could not be checked: ${(err as Error).message}` };
  }
}
