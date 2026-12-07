/**
 * ebay-token-check (daily): raise an alert for every connected eBay account
 * whose refresh token expires within 30 days, and clear the alert once the
 * account has been reconnected.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { channelAccounts } from '../../db/schema/index.js';
import { raiseAlert, resolveAlert } from './alerts.js';
import { EXPIRY_WARNING_MS } from './connection.service.js';

export async function runTokenCheck(now: Date = new Date()): Promise<{ warned: string[] }> {
  const db = getDb();
  const accounts = await db
    .select()
    .from(channelAccounts)
    .where(and(eq(channelAccounts.provider, 'ebay'), eq(channelAccounts.status, 'connected'), isNotNull(channelAccounts.refreshExpiresAt)));
  const warned: string[] = [];
  for (const a of accounts) {
    const cause = `token_expiring:${a.id}`;
    const left = a.refreshExpiresAt!.getTime() - now.getTime();
    if (left < EXPIRY_WARNING_MS) {
      const days = Math.max(0, Math.floor(left / 86_400_000));
      await raiseAlert({
        kind: 'token_expiring',
        causeKey: cause,
        severity: days <= 7 ? 'urgent' : 'warning',
        message: `The eBay authorisation for ${a.displayName ?? 'the seller account'} expires in ${days} day${days === 1 ? '' : 's'}. Reconnect it from Integrations → eBay → Connection before then.`,
        entityType: 'channel_account',
        entityId: a.id,
        details: { refreshExpiresAt: a.refreshExpiresAt!.toISOString() },
      });
      warned.push(a.id);
    } else {
      await resolveAlert(cause);
    }
  }
  return { warned };
}
