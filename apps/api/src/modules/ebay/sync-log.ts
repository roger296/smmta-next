/**
 * `runLogged`: every outbound eBay call goes through here (docs/ebay/SPEC.md §
 * Reliability; the gl_posting_log pattern).
 *
 *  - Keyed by a fixed idempotency key per entity and operation. A key already
 *    recorded as succeeded is NOT called again; its stored result is returned.
 *  - Attempts, status, HTTP status and redacted excerpts are stored.
 *  - An ambiguous result (timeout, unknown outcome) is stored as such and is
 *    never retried blindly: the next run must first call the caller's
 *    `reconcile` step, which reads eBay's state and says whether the change
 *    already happened. With no reconcile step, a retry is refused.
 *  - A claim left `in_progress` by a crashed worker is treated as ambiguous
 *    once it is older than the stale window.
 *  - In dry-run mode nothing is called; the row records what would have been sent.
 */
import { and, eq, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { ebaySyncLog } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { EbayAmbiguousError, EbayHttpError, EbayMalformedReplyError, type EbayApi } from '../../integrations/ebay/index.js';

export interface LoggedCall {
  channelId?: string | null;
  accountId?: string | null;
  api: EbayApi;
  entityType: string;
  entityId: string;
  operation: string;
  /** Fixed per entity and operation (plus whatever makes a deliberate repeat distinct). */
  key: string;
  /** What is sent, for the audit excerpt (redacted before storing). */
  request?: unknown;
}

export type ReconcileResult<T> = { done: true; result: T } | { done: false };

export interface RunOptions<T> {
  /** Reads eBay's state after an ambiguous or interrupted attempt. */
  reconcile?: () => Promise<ReconcileResult<T>>;
  /** 'dry-run': record, do not call. Default 'live'. */
  mode?: 'live' | 'dry-run';
  /** A claim older than this is taken to be from a crashed worker. Default 10 minutes. */
  staleAfterMs?: number;
}

export type RunOutcome<T> =
  | { status: 'succeeded'; result: T; skipped: boolean; reconciled: boolean }
  | { status: 'dry_run' };

export class EbayCallInProgressError extends Error {
  constructor(key: string) {
    super(`eBay call ${key} is already running`);
    this.name = 'EbayCallInProgressError';
  }
}

export class EbayBlindRetryRefusedError extends Error {
  constructor(key: string) {
    super(`eBay call ${key} had an unknown outcome and has no reconcile step; a person must check eBay before it is retried`);
    this.name = 'EbayBlindRetryRefusedError';
  }
}

const SECRET_KEY = /token|authori[sz]ation|secret|password|credential|verification/i;
const PERSONAL_KEY = /^(email|phoneNumber|primaryPhone|fullName|companyName|addressLine1|addressLine2|postalCode|username|buyerRegistrationAddress|taxIdentifier)$/i;

/** A copy safe to store: no token, secret or buyer detail; bounded in size. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 6) return '[…]';
  if (typeof value === 'string') {
    if (/^Bearer\s/i.test(value) || /^v\^1\.1#/.test(value)) return '[redacted]';
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((v) => redact(v, depth + 1));
    return value.length > 20 ? [...items, `…${value.length - 20} more`] : items;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(k)) out[k] = '[redacted]';
    else if (PERSONAL_KEY.test(k)) out[k] = '[personal]';
    else out[k] = redact(v, depth + 1);
  }
  return out;
}

type Row = typeof ebaySyncLog.$inferSelect;

export async function findLogged(key: string): Promise<Row | undefined> {
  const db = getDb();
  const [row] = await db.select().from(ebaySyncLog).where(eq(ebaySyncLog.idempotencyKey, key));
  return row;
}

export async function runLogged<T>(call: LoggedCall, fn: () => Promise<T>, opts: RunOptions<T> = {}): Promise<RunOutcome<T>> {
  const db = getDb();
  const mode = opts.mode ?? 'live';
  const staleAfterMs = opts.staleAfterMs ?? 10 * 60_000;
  const base = {
    companyId: getSingletonCompanyId(),
    channelId: call.channelId ?? null,
    accountId: call.accountId ?? null,
    api: call.api,
    entityType: call.entityType,
    entityId: call.entityId,
    operation: call.operation,
    idempotencyKey: call.key,
    requestExcerpt: redact(call.request) as object | null,
  };

  if (mode === 'dry-run') {
    const existing = await findLogged(call.key);
    if (existing?.status === 'succeeded') {
      return { status: 'succeeded', result: existing.result as T, skipped: true, reconciled: false };
    }
    await db
      .insert(ebaySyncLog)
      .values({ ...base, status: 'dry_run', completedAt: new Date() })
      .onConflictDoUpdate({
        target: ebaySyncLog.idempotencyKey,
        set: { status: 'dry_run', requestExcerpt: base.requestExcerpt, completedAt: new Date(), updatedAt: new Date() },
        // An unknown outcome or a live call in progress must survive a spell in
        // dry-run: going live again has to read eBay back first.
        where: sql`${ebaySyncLog.status} NOT IN ('succeeded', 'ambiguous', 'in_progress')`,
      });
    return { status: 'dry_run' };
  }

  // Claim the key. A fresh insert is ours outright.
  const now = new Date();
  const inserted = await db
    .insert(ebaySyncLog)
    .values({ ...base, status: 'in_progress', claimedAt: now })
    .onConflictDoNothing({ target: ebaySyncLog.idempotencyKey })
    .returning({ id: ebaySyncLog.id });

  let needsReconcile = false;
  if (inserted.length === 0) {
    const decision = await db.transaction(async (tx) => {
      const [row] = await tx.select().from(ebaySyncLog).where(eq(ebaySyncLog.idempotencyKey, call.key)).for('update');
      if (!row) throw new Error(`sync log row ${call.key} vanished`);
      if (row.status === 'succeeded') return { kind: 'done' as const, row };
      const stale = !row.claimedAt || Date.now() - row.claimedAt.getTime() > staleAfterMs;
      if (row.status === 'in_progress' && !stale) return { kind: 'busy' as const };
      const ambiguous = row.status === 'ambiguous' || row.status === 'in_progress';
      if (ambiguous && !opts.reconcile) {
        await tx.update(ebaySyncLog).set({ status: 'ambiguous', updatedAt: new Date() }).where(eq(ebaySyncLog.id, row.id));
        return { kind: 'refused' as const };
      }
      await tx
        .update(ebaySyncLog)
        .set({ status: 'in_progress', claimedAt: new Date(), requestExcerpt: base.requestExcerpt, updatedAt: new Date() })
        .where(eq(ebaySyncLog.id, row.id));
      return { kind: 'claimed' as const, ambiguous };
    });
    if (decision.kind === 'done') return { status: 'succeeded', result: decision.row.result as T, skipped: true, reconciled: false };
    if (decision.kind === 'busy') throw new EbayCallInProgressError(call.key);
    if (decision.kind === 'refused') throw new EbayBlindRetryRefusedError(call.key);
    needsReconcile = decision.ambiguous;
  }

  if (needsReconcile && opts.reconcile) {
    let rec: ReconcileResult<T>;
    try {
      rec = await opts.reconcile();
    } catch (err) {
      // Could not read eBay's state: leave it ambiguous for the next attempt.
      await finish(call.key, 'ambiguous', { error: err });
      throw err;
    }
    if (rec.done) {
      await finish(call.key, 'succeeded', { result: rec.result, reconciled: true });
      return { status: 'succeeded', result: rec.result, skipped: false, reconciled: true };
    }
  }

  await db
    .update(ebaySyncLog)
    .set({ attempts: sql`${ebaySyncLog.attempts} + 1`, updatedAt: new Date() })
    .where(eq(ebaySyncLog.idempotencyKey, call.key));
  try {
    const result = await fn();
    await finish(call.key, 'succeeded', { result });
    return { status: 'succeeded', result, skipped: false, reconciled: false };
  } catch (err) {
    // A wrong-shaped reply came after eBay answered 2xx: the change may have happened.
    const unknown = err instanceof EbayAmbiguousError || err instanceof EbayMalformedReplyError;
    await finish(call.key, unknown ? 'ambiguous' : 'failed', { error: err });
    throw err;
  }
}

async function finish(
  key: string,
  status: 'succeeded' | 'failed' | 'ambiguous',
  info: { result?: unknown; error?: unknown; reconciled?: boolean },
): Promise<void> {
  const db = getDb();
  const err = info.error as (Error & { status?: number }) | undefined;
  await db
    .update(ebaySyncLog)
    .set({
      status,
      result: status === 'succeeded' ? ((info.result ?? null) as object | null) : undefined,
      responseExcerpt:
        status === 'succeeded'
          ? (redact(info.reconciled ? { reconciled: true, result: info.result } : info.result) as object | null)
          : err instanceof EbayHttpError
            ? (redact({ errors: err.errors }) as object)
            : undefined,
      httpStatus: err instanceof EbayHttpError ? err.status : null,
      error: err ? String(err.message ?? err).slice(0, 2000) : null,
      completedAt: status === 'succeeded' ? new Date() : null,
      updatedAt: new Date(),
    })
    .where(and(eq(ebaySyncLog.idempotencyKey, key)));
}

/** Record a call that needs no idempotency (a token refresh, a read worth auditing). */
export async function recordCall(call: Omit<LoggedCall, 'key'> & { key?: string; status: 'succeeded' | 'failed'; error?: string; response?: unknown }): Promise<void> {
  const db = getDb();
  await db
    .insert(ebaySyncLog)
    .values({
      companyId: getSingletonCompanyId(),
      channelId: call.channelId ?? null,
      accountId: call.accountId ?? null,
      api: call.api,
      entityType: call.entityType,
      entityId: call.entityId,
      operation: call.operation,
      idempotencyKey: call.key ?? `${call.operation}:${call.entityId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      status: call.status,
      attempts: 1,
      error: call.error ?? null,
      requestExcerpt: redact(call.request) as object | null,
      responseExcerpt: redact(call.response) as object | null,
      completedAt: new Date(),
    })
    .onConflictDoNothing({ target: ebaySyncLog.idempotencyKey });
}
