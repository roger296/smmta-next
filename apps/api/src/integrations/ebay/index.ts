/**
 * eBay factory, in the shape of the Mollie factory. Returns the in-memory fake
 * under test or when no EBAY_CLIENT_ID is set (so the app boots and nothing
 * can reach eBay without a keyset); otherwise the real client for EBAY_ENV.
 * Tests inject their own fake with setEbayForTests / setEbayAuthForTests.
 */
import { getEnv } from '../../config/env.js';
import { EbayAuthClient } from './ebay-auth.js';
import { EbayClient } from './ebay.client.js';
import { FakeEbay, FakeEbayAuth } from './ebay.fake.js';
import type { EbayAuthPort, EbayGateway, EbayTokenProvider } from './ebay.types.js';

let _gateway: EbayGateway | undefined;
let _auth: EbayAuthPort | undefined;
let _appToken: { token: string; expiresAt: number } | undefined;

function useFake(): boolean {
  const env = getEnv();
  return env.NODE_ENV === 'test' || !env.EBAY_CLIENT_ID;
}

/** True when the app is talking to the in-memory fake, not eBay. */
export function isEbayFake(): boolean {
  return useFake();
}

export function getEbayAuth(): EbayAuthPort {
  if (!_auth) {
    const env = getEnv();
    _auth = useFake()
      ? new FakeEbayAuth()
      : new EbayAuthClient({ env: env.EBAY_ENV, clientId: env.EBAY_CLIENT_ID, clientSecret: env.EBAY_CLIENT_SECRET, ruName: env.EBAY_RU_NAME });
  }
  return _auth;
}

async function applicationToken(): Promise<string> {
  if (_appToken && _appToken.expiresAt - 300_000 > Date.now()) return _appToken.token;
  const grant = await getEbayAuth().applicationToken();
  _appToken = { token: grant.accessToken, expiresAt: Date.now() + grant.expiresIn * 1000 };
  return grant.accessToken;
}

/** The gateway. `tokens` authorises each call as the seller account named in its context. */
export function getEbay(tokens: EbayTokenProvider): EbayGateway {
  if (!_gateway) {
    const env = getEnv();
    _gateway = useFake() ? new FakeEbay(tokens) : new EbayClient({ env: env.EBAY_ENV, tokens, appToken: applicationToken });
  }
  return _gateway;
}

export function setEbayForTests(gateway: EbayGateway): void {
  _gateway = gateway;
}

export function setEbayAuthForTests(auth: EbayAuthPort): void {
  _auth = auth;
}

export function resetEbayForTests(): void {
  _gateway = undefined;
  _auth = undefined;
  _appToken = undefined;
}

export * from './ebay.types.js';
export * from './errors.js';
export { FakeEbay, FakeEbayAuth, type FakeBehaviour } from './ebay.fake.js';
export { EbayInvalidGrantError } from './ebay-auth.js';
export { pausedApis, resetRateLimitsForTests } from './rate-limits.js';
