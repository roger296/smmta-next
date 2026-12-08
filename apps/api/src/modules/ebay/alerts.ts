/**
 * Alert records (docs/ebay/SPEC.md § Alerts). Earlier sections only record;
 * section 10 sends unsent records to EBAY_ALERT_EMAIL. One open record per
 * cause: raising it again bumps the count rather than adding a row.
 */
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { ebayAlerts } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';

export type AlertSeverity = 'info' | 'warning' | 'urgent';

export interface RaiseAlertInput {
  kind: string;
  /** Identifies the cause; defaults to `kind:entityId`. */
  causeKey?: string;
  message: string;
  severity?: AlertSeverity;
  channelId?: string | null;
  entityType?: string;
  entityId?: string;
  details?: Record<string, unknown>;
}

export type AlertRow = typeof ebayAlerts.$inferSelect;

export async function raiseAlert(input: RaiseAlertInput): Promise<{ id: string; isNew: boolean }> {
  const db = getDb();
  const causeKey = input.causeKey ?? `${input.kind}:${input.entityId ?? 'all'}`;
  const res = await db.execute(sql`
    INSERT INTO ebay_alerts (company_id, channel_id, kind, cause_key, severity, message, entity_type, entity_id, details)
    VALUES (${getSingletonCompanyId()}, ${input.channelId ?? null}, ${input.kind}, ${causeKey}, ${input.severity ?? 'warning'},
            ${input.message}, ${input.entityType ?? null}, ${input.entityId ?? null}, ${input.details ? JSON.stringify(input.details) : null}::jsonb)
    ON CONFLICT (cause_key) WHERE resolved_at IS NULL
    DO UPDATE SET count = ebay_alerts.count + 1, last_raised_at = now(), message = EXCLUDED.message,
                  severity = CASE WHEN EXCLUDED.severity = 'urgent' OR ebay_alerts.severity = 'urgent' THEN 'urgent'
                                  WHEN EXCLUDED.severity = 'warning' OR ebay_alerts.severity = 'warning' THEN 'warning' ELSE 'info' END,
                  details = COALESCE(EXCLUDED.details, ebay_alerts.details), updated_at = now()
    RETURNING id, (xmax = 0) AS inserted
  `);
  const row = (res.rows as Array<{ id: string; inserted: boolean }>)[0]!;
  return { id: row.id, isNew: row.inserted };
}

/** Close the open alert for a cause (the problem went away). */
export async function resolveAlert(causeKey: string): Promise<boolean> {
  const db = getDb();
  const rows = await db
    .update(ebayAlerts)
    .set({ resolvedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(ebayAlerts.causeKey, causeKey), isNull(ebayAlerts.resolvedAt)))
    .returning({ id: ebayAlerts.id });
  return rows.length > 0;
}

export async function openAlerts(opts: { kind?: string; limit?: number } = {}): Promise<AlertRow[]> {
  const db = getDb();
  return db
    .select()
    .from(ebayAlerts)
    .where(and(isNull(ebayAlerts.resolvedAt), opts.kind ? eq(ebayAlerts.kind, opts.kind) : undefined))
    .orderBy(desc(ebayAlerts.lastRaisedAt))
    .limit(opts.limit ?? 200);
}

export async function findOpenAlert(causeKey: string): Promise<AlertRow | undefined> {
  const db = getDb();
  const [row] = await db.select().from(ebayAlerts).where(and(eq(ebayAlerts.causeKey, causeKey), isNull(ebayAlerts.resolvedAt)));
  return row;
}
