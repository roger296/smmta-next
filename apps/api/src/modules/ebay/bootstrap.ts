/**
 * Makes sure an eBay site's channel exists and carries a site profile.
 * Idempotent: an existing channel keeps its config, gaining a profile only if
 * it has none. Used by scripts/ebay/bootstrap-ebay-channel.ts and by tests.
 */
import { eq, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { channels } from '../../db/schema/index.js';
import { DEFAULT_MARKETPLACE_ID, initialSiteConfig } from './site-profile.js';
import { ensureDefaultRules } from './scope.service.js';

/** Makes sure the channel exists with a profile, and has the two default listing rules (B6). */
export async function ensureEbayChannel(
  slug = 'ebay-uk',
  opts: { displayName?: string; marketplaceId?: string } = {},
): Promise<{ id: string; created: boolean; profileAdded: boolean; rulesSeeded: number }> {
  const res = await ensureChannelRow(slug, opts);
  return { ...res, rulesSeeded: await ensureDefaultRules(res.id) };
}

async function ensureChannelRow(
  slug: string,
  opts: { displayName?: string; marketplaceId?: string },
): Promise<{ id: string; created: boolean; profileAdded: boolean }> {
  const db = getDb();
  const config = initialSiteConfig(opts.marketplaceId ?? DEFAULT_MARKETPLACE_ID);
  const [existing] = await db.select().from(channels).where(eq(channels.slug, slug));
  if (!existing) {
    const [row] = await db
      .insert(channels)
      .values({ slug, kind: 'MARKETPLACE', displayName: opts.displayName ?? 'eBay UK', isActive: true, config })
      .onConflictDoNothing({ target: channels.slug })
      .returning({ id: channels.id });
    if (row) return { id: row.id, created: true, profileAdded: true };
    return ensureChannelRow(slug, opts);
  }
  if (existing.config && typeof existing.config === 'object' && 'siteProfile' in existing.config) {
    return { id: existing.id, created: false, profileAdded: false };
  }
  await db
    .update(channels)
    .set({ config: sql`coalesce(${channels.config}, '{}'::jsonb) || ${JSON.stringify(config)}::jsonb`, updatedAt: new Date() })
    .where(eq(channels.id, existing.id));
  return { id: existing.id, created: false, profileAdded: true };
}
