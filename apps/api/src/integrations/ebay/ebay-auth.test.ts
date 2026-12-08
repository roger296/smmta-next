import { describe, expect, it, vi } from 'vitest';
import { EbayAuthClient, EbayInvalidGrantError } from './ebay-auth.js';
import { mapResult } from './apis/cancellation.js';
import { EbayMalformedReplyError } from './errors.js';

function client(reply: { status: number; body: unknown }) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(reply.body), { status: reply.status }));
  return { c: new EbayAuthClient({ env: 'sandbox', clientId: 'cid', clientSecret: 'secret', ruName: 'ru', fetchImpl: fetchImpl as unknown as typeof fetch }), fetchImpl };
}

describe('EbayAuthClient', () => {
  it('builds the consent address with the client, RuName, scopes and state', () => {
    const { c } = client({ status: 200, body: {} });
    const url = new URL(c.consentUrl('st.sig', ['s1', 's2']));
    expect(url.origin).toBe('https://auth.sandbox.ebay.com');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('redirect_uri')).toBe('ru');
    expect(url.searchParams.get('scope')).toBe('s1 s2');
    expect(url.searchParams.get('state')).toBe('st.sig');
  });

  it('exchanges a code with basic auth and reads both tokens', async () => {
    const { c, fetchImpl } = client({ status: 200, body: { access_token: 'a', expires_in: 7200, refresh_token: 'r', refresh_token_expires_in: 47304000 } });
    const g = await c.exchangeCode('the-code');
    expect(g).toEqual({ accessToken: 'a', expiresIn: 7200, refreshToken: 'r', refreshTokenExpiresIn: 47304000 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.sandbox.ebay.com/identity/v1/oauth2/token');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from('cid:secret').toString('base64')}`);
    expect(String(init.body)).toContain('grant_type=authorization_code');
  });

  it('turns invalid_grant into EbayInvalidGrantError', async () => {
    const { c } = client({ status: 400, body: { error: 'invalid_grant', error_description: 'expired' } });
    await expect(c.refresh('r', ['s'])).rejects.toBeInstanceOf(EbayInvalidGrantError);
  });
});

describe('Cancellation API result mapping', () => {
  it('reads a success union member', () => {
    const r = mapResult({ contractCancellation: { cancellationId: 'c1', status: { code: 'COMPLETED' }, lineItems: [{ orderLineItem: { orderReference: { orderId: 'o1' } } }, { orderLineItem: { orderReference: { orderId: 'o1' } } }] } });
    expect(r).toEqual({ ok: true, cancellation: { cancellationId: 'c1', status: 'COMPLETED', requester: undefined, requestedAt: undefined, closedAt: null, orderIds: ['o1'] } });
  });

  it('reads a business error union member', () => {
    expect(mapResult({ __typename: 'ContractCancellationActionNotPermittedError', errorCode: 'X', errorMessage: 'no' })).toEqual({
      ok: false,
      errorType: 'ContractCancellationActionNotPermittedError',
      errorCode: 'X',
      message: 'no',
    });
  });

  it('refuses an empty result', () => {
    expect(() => mapResult(undefined)).toThrow(EbayMalformedReplyError);
  });
});
