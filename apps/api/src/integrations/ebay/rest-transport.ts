/**
 * REST transport for eBay's Sell and Commerce APIs.
 *
 *  - Base address from EBAY_ENV (sandbox or production).
 *  - Marketplace and language headers from the call context (the site profile).
 *  - 401: one forced token refresh and one retry, never more.
 *  - 429: the API is paused until its reset time and EbayRateLimitError is thrown.
 *  - 5xx: bounded retries with backoff for calls that are safe to repeat (GET,
 *    PUT, DELETE); for a POST the outcome is unknown, so it is ambiguous.
 *  - Timeout: ambiguous, distinct from a failure. A repeatable call is retried
 *    within the bound first.
 */
import type { EbayApi, EbayCallContext, EbayErrorDetail, EbayTokenProvider } from './ebay.types.js';
import {
  EbayAmbiguousError,
  EbayHttpError,
  EbayMalformedReplyError,
  EbayRateLimitError,
  EbayUnauthorisedError,
} from './errors.js';
import { apiPausedUntil, pauseApi, resetTimeFrom } from './rate-limits.js';

export type EbayEnvironment = 'sandbox' | 'production';

const HOSTS: Record<EbayEnvironment, { api: string; apim: string }> = {
  production: { api: 'https://api.ebay.com', apim: 'https://apim.ebay.com' },
  sandbox: { api: 'https://api.sandbox.ebay.com', apim: 'https://apim.sandbox.ebay.com' },
};

const BASE_PATHS: Record<Exclude<EbayApi, 'cancellation'>, string> = {
  inventory: '/sell/inventory/v1',
  fulfillment: '/sell/fulfillment/v1',
  account: '/sell/account/v1',
  notification: '/commerce/notification/v1',
  taxonomy: '/commerce/taxonomy/v1',
  metadata: '/sell/metadata/v1',
  media: '/commerce/media/v1_beta',
  identity: '/identity/v1',
};

export function restBaseUrl(env: EbayEnvironment, api: Exclude<EbayApi, 'cancellation'>): string {
  const host = api === 'media' ? HOSTS[env].apim : HOSTS[env].api;
  return `${host}${BASE_PATHS[api]}`;
}

export function apiHost(env: EbayEnvironment): string {
  return HOSTS[env].api;
}

export interface RestRequest {
  api: Exclude<EbayApi, 'cancellation'>;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Path below the API's base, e.g. `/inventory_item/ABC`. */
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** Account and site. `marketplaceId` / `contentLanguage` may be omitted for app-level calls. */
  ctx: Pick<EbayCallContext, 'accountId'> & Partial<Pick<EbayCallContext, 'marketplaceId' | 'contentLanguage'>>;
  /** Safe to send twice with the same effect. Defaults: GET/PUT/DELETE yes, POST no. */
  repeatable?: boolean;
  /** Return null instead of throwing on 404. */
  notFoundAsNull?: boolean;
  /** Use an application token instead of the seller's (getPublicKey). */
  appToken?: boolean;
}

export interface RestResponse<T> {
  status: number;
  body: T | null;
  headers: Headers;
}

export interface RestTransportOptions {
  env: EbayEnvironment;
  tokens: EbayTokenProvider;
  /** Application (client-credentials) token source, for app-level calls. */
  appToken?: () => Promise<string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Retries after the first attempt, for repeatable calls only. */
  maxRetries?: number;
  backoffMs?: (attempt: number) => number;
  sleep?: (ms: number) => Promise<void>;
}

const CONNECTION_NEVER_MADE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET_BEFORE_SEND']);

function errorCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | undefined;
  return e?.cause?.code ?? e?.code;
}

export class RestTransport {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly backoffMs: (attempt: number) => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: RestTransportOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.backoffMs = opts.backoffMs ?? ((n) => Math.min(30_000, 500 * 2 ** n));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async request<T>(req: RestRequest): Promise<RestResponse<T>> {
    const paused = apiPausedUntil(req.api);
    if (paused) throw new EbayRateLimitError(req.api, paused);

    const repeatable = req.repeatable ?? req.method !== 'POST';
    const url = new URL(`${restBaseUrl(this.opts.env, req.api)}${req.path}`);
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    let refreshed = false;
    let retries = 0;
    let token = await this.token(req, false);

    for (;;) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      };
      if (req.body !== undefined) headers['Content-Type'] = 'application/json';
      if (req.ctx.marketplaceId) headers['X-EBAY-C-MARKETPLACE-ID'] = req.ctx.marketplaceId;
      if (req.ctx.contentLanguage) {
        headers['Content-Language'] = req.ctx.contentLanguage;
        headers['Accept-Language'] = req.ctx.contentLanguage;
      }

      let res: Response;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        res = await this.fetchImpl(url, {
          method: req.method,
          headers,
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const code = errorCode(err);
        if (code && CONNECTION_NEVER_MADE.has(code)) {
          // Nothing reached eBay: a plain failure, safe to retry later.
          throw new EbayHttpError(req.api, 0, [], `eBay ${req.api} API could not be reached (${code})`);
        }
        const reason = controller.signal.aborted ? 'timeout' : 'network';
        if (repeatable && retries < this.maxRetries) {
          await this.sleep(this.backoffMs(retries++));
          continue;
        }
        throw new EbayAmbiguousError(req.api, reason);
      }
      clearTimeout(timer);

      if (res.status === 401) {
        if (refreshed) throw new EbayUnauthorisedError(req.api);
        refreshed = true;
        token = await this.token(req, true);
        continue;
      }
      if (res.status === 429) {
        const resetAt = resetTimeFrom(res.headers);
        pauseApi(req.api, resetAt);
        throw new EbayRateLimitError(req.api, resetAt);
      }
      if (res.status >= 500) {
        if (repeatable && retries < this.maxRetries) {
          await this.sleep(this.backoffMs(retries++));
          continue;
        }
        const errors = await readErrors(res);
        if (repeatable) throw new EbayHttpError(req.api, res.status, errors);
        throw new EbayAmbiguousError(req.api, 'server_error', `eBay ${req.api} API: HTTP ${res.status}; outcome unknown`);
      }
      if (res.status === 404 && req.notFoundAsNull) {
        return { status: 404, body: null, headers: res.headers };
      }
      if (res.status >= 400) {
        throw new EbayHttpError(req.api, res.status, await readErrors(res));
      }

      let text: string;
      try {
        text = await res.text();
      } catch {
        // The connection dropped after eBay's 2xx: a read can be asked again;
        // a change may have happened.
        if (repeatable && retries < this.maxRetries) {
          await this.sleep(this.backoffMs(retries++));
          continue;
        }
        throw new EbayAmbiguousError(req.api, 'network', `eBay ${req.api} API: the reply was lost after a 2xx; outcome unknown`);
      }
      if (!text) return { status: res.status, body: null, headers: res.headers };
      try {
        return { status: res.status, body: JSON.parse(text) as T, headers: res.headers };
      } catch {
        if (repeatable) throw new EbayMalformedReplyError(req.api, 'not JSON');
        throw new EbayAmbiguousError(req.api, 'malformed');
      }
    }
  }

  private async token(req: RestRequest, force: boolean): Promise<string> {
    if (req.appToken) {
      if (!this.opts.appToken) throw new Error('RestTransport: no application token source configured');
      return this.opts.appToken();
    }
    return force ? this.opts.tokens.forceRefresh(req.ctx.accountId) : this.opts.tokens.getAccessToken(req.ctx.accountId);
  }
}

async function readErrors(res: Response): Promise<EbayErrorDetail[]> {
  try {
    const body = (await res.json()) as { errors?: EbayErrorDetail[] };
    return Array.isArray(body?.errors) ? body.errors : [];
  } catch {
    return [];
  }
}
