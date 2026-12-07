/**
 * eBay OAuth (authorisation code grant) for the seller, plus the application
 * token used for app-level calls such as fetching a notification public key.
 *
 * The seller grants access once on eBay's consent page; eBay sends the browser
 * back to the RuName's accept URL, which points at the admin's callback, with
 * a `code`. That code is exchanged for a refresh token (about 18 months) and
 * an access token (about 2 hours). Storing, encrypting and refreshing those
 * tokens is the token store's job (modules/ebay/token.service.ts); this file
 * only speaks to eBay.
 */
import type { EbayAuthPort, EbayTokenGrant } from './ebay.types.js';
import { EbayError, EbayHttpError } from './errors.js';
import type { EbayEnvironment } from './rest-transport.js';
import { apiHost } from './rest-transport.js';

const AUTH_HOSTS: Record<EbayEnvironment, string> = {
  production: 'https://auth.ebay.com',
  sandbox: 'https://auth.sandbox.ebay.com',
};

/** eBay refused the refresh token or the code: the grant is no longer usable. */
export class EbayInvalidGrantError extends EbayError {
  constructor(detail: string) {
    super(`eBay refused the authorisation grant: ${detail}`);
  }
}

export interface EbayAuthClientOptions {
  env: EbayEnvironment;
  clientId: string;
  clientSecret: string;
  ruName: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface TokenReply {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

export class EbayAuthClient implements EbayAuthPort {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: EbayAuthClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  consentUrl(state: string, scopes: readonly string[]): string {
    const url = new URL(`${AUTH_HOSTS[this.opts.env]}/oauth2/authorize`);
    url.searchParams.set('client_id', this.opts.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', this.opts.ruName);
    url.searchParams.set('scope', scopes.join(' '));
    url.searchParams.set('state', state);
    return url.toString();
  }

  exchangeCode(code: string): Promise<EbayTokenGrant> {
    return this.token({ grant_type: 'authorization_code', code, redirect_uri: this.opts.ruName });
  }

  refresh(refreshToken: string, scopes: readonly string[]): Promise<EbayTokenGrant> {
    return this.token({ grant_type: 'refresh_token', refresh_token: refreshToken, scope: scopes.join(' ') });
  }

  applicationToken(): Promise<EbayTokenGrant> {
    return this.token({ grant_type: 'client_credentials', scope: 'https://api.ebay.com/oauth/api_scope' });
  }

  private async token(form: Record<string, string>): Promise<EbayTokenGrant> {
    const basic = Buffer.from(`${this.opts.clientId}:${this.opts.clientSecret}`).toString('base64');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 30_000);
    let res: Response;
    try {
      res = await this.fetchImpl(`${apiHost(this.opts.env)}/identity/v1/oauth2/token`, {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form).toString(),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const reply = (await res.json().catch(() => ({}))) as TokenReply;
    if (!res.ok) {
      if (reply.error === 'invalid_grant') throw new EbayInvalidGrantError(reply.error_description ?? 'invalid_grant');
      throw new EbayHttpError('identity', res.status, [], `eBay token endpoint refused the request (HTTP ${res.status}${reply.error ? `, ${reply.error}` : ''})`);
    }
    if (!reply.access_token || typeof reply.expires_in !== 'number') {
      throw new EbayHttpError('identity', res.status, [], 'eBay token endpoint sent no access token');
    }
    return {
      accessToken: reply.access_token,
      expiresIn: reply.expires_in,
      refreshToken: reply.refresh_token,
      refreshTokenExpiresIn: reply.refresh_token_expires_in,
    };
  }
}
