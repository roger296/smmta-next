/**
 * Errors the eBay client raises. Callers branch on the class:
 *
 *  - EbayAmbiguousError: the request may or may not have taken effect (a
 *    timeout, a dropped connection, a 5xx on a non-repeatable call). Never
 *    retried blindly: eBay's state is read back first (docs/ebay/SPEC.md §
 *    Reliability).
 *  - EbayRateLimitError: eBay said slow down (REST 429, or RATE_LIMITED inside
 *    a GraphQL 200). That API's queue is paused until `resetAt`.
 *  - EbayTokenRevokedError: the seller's refresh token no longer works; the
 *    account must be reconnected.
 *  - EbayHttpError: eBay refused the call; nothing happened, so it is safe to
 *    fix and retry.
 *  - EbayMalformedReplyError: a reply that is not what eBay documents. For a
 *    change this is ambiguous; for a read it is a failure.
 */
import type { EbayApi, EbayErrorDetail } from './ebay.types.js';

export class EbayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class EbayHttpError extends EbayError {
  constructor(
    public readonly api: EbayApi,
    public readonly status: number,
    public readonly errors: EbayErrorDetail[] = [],
    message?: string,
  ) {
    super(message ?? `eBay ${api} API refused the call (HTTP ${status})${errors[0]?.message ? `: ${errors[0].message}` : ''}`);
  }

  /** eBay's numeric error ids, for matching specific refusals (e.g. 25129). */
  get errorIds(): number[] {
    return this.errors.map((e) => e.errorId).filter((n): n is number => typeof n === 'number');
  }
}

export class EbayAmbiguousError extends EbayError {
  constructor(
    public readonly api: EbayApi,
    public readonly reason: 'timeout' | 'network' | 'server_error' | 'malformed',
    message?: string,
  ) {
    super(message ?? `eBay ${api} API: outcome unknown (${reason})`);
  }
}

export class EbayRateLimitError extends EbayError {
  constructor(
    public readonly api: EbayApi,
    public readonly resetAt: Date,
  ) {
    super(`eBay ${api} API rate limit reached; paused until ${resetAt.toISOString()}`);
  }
}

export class EbayTokenRevokedError extends EbayError {
  constructor(public readonly accountId: string, detail?: string) {
    super(`eBay authorisation for account ${accountId} is no longer valid${detail ? ` (${detail})` : ''}; reconnect it from Integrations → eBay`);
  }
}

export class EbayUnauthorisedError extends EbayError {
  constructor(public readonly api: EbayApi) {
    super(`eBay ${api} API refused the access token after a refresh`);
  }
}

export class EbayMalformedReplyError extends EbayError {
  constructor(public readonly api: EbayApi, detail: string) {
    super(`eBay ${api} API sent a reply that could not be read: ${detail}`);
  }
}

export class EbayGraphqlError extends EbayError {
  constructor(public readonly api: EbayApi, public readonly codes: string[], message: string) {
    super(`eBay ${api} API: ${message}`);
  }
}

/** True for an error after which the change may already have happened on eBay. */
export function isAmbiguous(err: unknown): boolean {
  return err instanceof EbayAmbiguousError;
}
