/**
 * GraphQL transport for eBay's GraphQL APIs (the Cancellation API).
 *
 * Same rules as the REST transport, plus: eBay reports errors, including
 * rate limiting, INSIDE an HTTP 200, so every reply's `errors` array is
 * inspected. `RATE_LIMITED` pauses the API exactly like a REST 429.
 *
 * Every GraphQL call is a POST, so a timeout or 5xx on a mutation is
 * ambiguous; a query (`repeatable: true`) is retried within the bound.
 *
 * // UNVERIFIED: the endpoint addresses. eBay's GraphQL reference pages list
 * the path `/graphql` for every operation but not the host; the hosts below
 * follow eBay's GraphQL Explorer. Confirm in the sandbox smoke test.
 */
import type { EbayApi, EbayCallContext, EbayTokenProvider } from './ebay.types.js';
import {
  EbayAmbiguousError,
  EbayGraphqlError,
  EbayHttpError,
  EbayMalformedReplyError,
  EbayRateLimitError,
  EbayUnauthorisedError,
} from './errors.js';
import { apiPausedUntil, pauseApi, resetTimeFrom } from './rate-limits.js';
import type { EbayEnvironment } from './rest-transport.js';

const GRAPHQL_URLS: Record<EbayEnvironment, string> = {
  production: 'https://graphql.ebay.com/graphql', // UNVERIFIED
  sandbox: 'https://graphql.sandbox.ebay.com/graphql', // UNVERIFIED
};

export function graphqlUrl(env: EbayEnvironment): string {
  return GRAPHQL_URLS[env];
}

export interface GraphqlRequest {
  api: EbayApi;
  query: string;
  variables?: Record<string, unknown>;
  ctx: Pick<EbayCallContext, 'accountId'> & Partial<Pick<EbayCallContext, 'marketplaceId'>>;
  /** True for a query (safe to repeat); false (default) for a mutation. */
  repeatable?: boolean;
}

interface GraphqlReply<T> {
  data?: T;
  errors?: Array<{ message?: string; extensions?: { code?: string; [k: string]: unknown } }>;
}

export interface GraphqlTransportOptions {
  env: EbayEnvironment;
  tokens: EbayTokenProvider;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  backoffMs?: (attempt: number) => number;
  sleep?: (ms: number) => Promise<void>;
}

const RATE_LIMIT_CODES = new Set(['RATE_LIMITED', 'TOO_MANY_REQUESTS']);
const AUTH_CODES = new Set(['UNAUTHENTICATED', 'UNAUTHORIZED']);

export class GraphqlTransport {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly backoffMs: (attempt: number) => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: GraphqlTransportOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.backoffMs = opts.backoffMs ?? ((n) => Math.min(30_000, 500 * 2 ** n));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async request<T>(req: GraphqlRequest): Promise<T> {
    const paused = apiPausedUntil(req.api);
    if (paused) throw new EbayRateLimitError(req.api, paused);

    const repeatable = req.repeatable ?? false;
    let refreshed = false;
    let retries = 0;
    let token = await this.opts.tokens.getAccessToken(req.ctx.accountId);

    for (;;) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (req.ctx.marketplaceId) headers['X-EBAY-C-MARKETPLACE-ID'] = req.ctx.marketplaceId;

      let res: Response;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        res = await this.fetchImpl(graphqlUrl(this.opts.env), {
          method: 'POST',
          headers,
          body: JSON.stringify({ query: req.query, variables: req.variables ?? {} }),
          signal: controller.signal,
        });
      } catch {
        clearTimeout(timer);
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
        token = await this.opts.tokens.forceRefresh(req.ctx.accountId);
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
        if (repeatable) throw new EbayHttpError(req.api, res.status);
        throw new EbayAmbiguousError(req.api, 'server_error');
      }
      if (res.status >= 400) throw new EbayHttpError(req.api, res.status);

      let reply: GraphqlReply<T>;
      try {
        reply = (await res.json()) as GraphqlReply<T>;
      } catch {
        if (repeatable) throw new EbayMalformedReplyError(req.api, 'not JSON');
        throw new EbayAmbiguousError(req.api, 'malformed');
      }

      const errors = Array.isArray(reply.errors) ? reply.errors : [];
      const codes = errors.map((e) => String(e.extensions?.code ?? '')).filter(Boolean);
      if (codes.some((c) => RATE_LIMIT_CODES.has(c))) {
        const resetAt = rateLimitResetFrom(errors) ?? resetTimeFrom(res.headers);
        pauseApi(req.api, resetAt);
        throw new EbayRateLimitError(req.api, resetAt);
      }
      if (codes.some((c) => AUTH_CODES.has(c))) {
        if (refreshed) throw new EbayUnauthorisedError(req.api);
        refreshed = true;
        token = await this.opts.tokens.forceRefresh(req.ctx.accountId);
        continue;
      }
      if (errors.length > 0) {
        // A GraphQL error means the operation was not executed (validation,
        // schema or permission), so it is a refusal, not an ambiguous result.
        throw new EbayGraphqlError(req.api, codes, errors.map((e) => e.message ?? 'error').join('; '));
      }
      if (reply.data === undefined || reply.data === null) {
        if (repeatable) throw new EbayMalformedReplyError(req.api, 'no data');
        throw new EbayAmbiguousError(req.api, 'malformed');
      }
      return reply.data;
    }
  }
}

function rateLimitResetFrom(errors: GraphqlReply<unknown>['errors']): Date | null {
  for (const e of errors ?? []) {
    const ext = e.extensions ?? {};
    const raw = ext.resetAt ?? ext.retryAfter ?? ext.retryAfterSeconds;
    if (typeof raw === 'number') return new Date(Date.now() + raw * 1000);
    if (typeof raw === 'string') {
      const at = Date.parse(raw);
      if (!Number.isNaN(at)) return new Date(at);
      const n = Number(raw);
      if (Number.isFinite(n)) return new Date(Date.now() + n * 1000);
    }
  }
  return null;
}
