/**
 * The seller's own policies and our inventory locations (decision B11).
 *
 *  - Payment and returns policies are not created by code: they are read from
 *    eBay for the site, a person picks one of each on the Connection screen,
 *    and the ids are stored in the channel settings.
 *  - One eBay inventory location per warehouse and per drop-ship supplier,
 *    with keys derived from their names and slugs, created idempotently. The
 *    keys are kept in `channels.config.locationKeys` for the listing mapper.
 */
import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { supplierAddresses, suppliers, warehouses } from '../../db/schema/index.js';
import { getEbay, type EbayInventoryLocation, type EbayPolicySummary } from '../../integrations/ebay/index.js';
import { callContext, loadEbayChannel, patchChannelConfig, type EbayChannel } from './ebay-channels.js';
import { outboundMode } from './guard.js';
import { runLogged } from './sync-log.js';
import { getEbayTokens } from './token.service.js';

export async function sellerPolicies(ch: EbayChannel): Promise<{ payment: EbayPolicySummary[]; returns: EbayPolicySummary[] }> {
  const ctx = callContext(ch);
  const listing = getEbay(getEbayTokens()).listing;
  const [payment, returns] = await Promise.all([listing.getPaymentPolicies(ctx), listing.getReturnPolicies(ctx)]);
  return { payment, returns };
}

const slugPart = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** eBay merchantLocationKey: at most 36 characters of letters, digits, - and _. */
export function warehouseLocationKey(w: { id: string; name: string }): string {
  return `wh-${slugPart(w.name).slice(0, 22)}-${w.id.replace(/-/g, '').slice(0, 8)}`.slice(0, 36);
}

export function supplierLocationKey(s: { id: string; slug: string | null; name: string }): string {
  return `sup-${slugPart(s.slug || s.name).slice(0, 23)}-${s.id.replace(/-/g, '').slice(0, 8)}`.slice(0, 36);
}

export interface LocationKeys {
  warehouse: Record<string, string>;
  supplier: Record<string, string>;
}

export function locationKeysOf(ch: EbayChannel): LocationKeys {
  const raw = (ch.channel.config?.locationKeys ?? {}) as Partial<LocationKeys>;
  return { warehouse: raw.warehouse ?? {}, supplier: raw.supplier ?? {} };
}

export interface LocationResult {
  key: string;
  kind: 'warehouse' | 'supplier';
  refId: string;
  name: string;
  outcome: 'created' | 'existing' | 'dry_run' | 'skipped';
  reason?: string;
}

function addressOrReason(a: { line1?: string | null; city?: string | null; postCode?: string | null; country?: string | null }, fallbackCountry: string): EbayInventoryLocation['location'] | string {
  const country = (a.country ?? '').trim().toUpperCase();
  const iso = /^[A-Z]{2}$/.test(country) ? country : fallbackCountry;
  if (!a.postCode && !a.city) return 'no postcode or town on the address';
  return { address: { addressLine1: a.line1 ?? undefined, city: a.city ?? undefined, postalCode: a.postCode ?? undefined, country: iso } };
}

export async function ensureLocations(channelId: string): Promise<LocationResult[]> {
  const ch = await loadEbayChannel(channelId);
  const mode = outboundMode('setup', ch);
  const ctx = callContext(ch);
  const listing = getEbay(getEbayTokens()).listing;
  const db = getDb();

  const whs = await db.select().from(warehouses).where(isNull(warehouses.deletedAt));
  const sups = await db
    .select({ id: suppliers.id, name: suppliers.name, slug: suppliers.slug, countryCode: suppliers.countryCode })
    .from(suppliers)
    .where(and(eq(suppliers.isDropshipActive, true), isNull(suppliers.deletedAt)));
  const addrs = sups.length ? await db.select().from(supplierAddresses).where(isNull(supplierAddresses.deletedAt)) : [];

  const wanted: Array<{ kind: 'warehouse' | 'supplier'; refId: string; name: string; key: string; location: EbayInventoryLocation['location'] | string }> = [
    ...whs.map((w) => ({
      kind: 'warehouse' as const,
      refId: w.id,
      name: w.name,
      key: warehouseLocationKey(w),
      location: addressOrReason({ line1: w.addressLine1, city: w.city, postCode: w.postCode, country: w.country }, ch.profile.homeCountry),
    })),
    ...sups.map((s) => {
      const a = addrs.filter((x) => x.supplierId === s.id).sort((x, y) => (x.addressType === 'WAREHOUSE' ? -1 : 0) - (y.addressType === 'WAREHOUSE' ? -1 : 0))[0];
      return {
        kind: 'supplier' as const,
        refId: s.id,
        name: s.name,
        key: supplierLocationKey(s),
        location: a ? addressOrReason({ line1: a.line1, city: a.city, postCode: a.postCode, country: a.country ?? s.countryCode }, ch.profile.homeCountry) : 'the supplier has no address',
      };
    }),
  ];

  const keys = locationKeysOf(ch);
  const results: LocationResult[] = [];
  for (const w of wanted) {
    if (typeof w.location === 'string') {
      results.push({ key: w.key, kind: w.kind, refId: w.refId, name: w.name, outcome: 'skipped', reason: w.location });
      continue;
    }
    const body: EbayInventoryLocation = { name: w.name.slice(0, 1000), location: w.location, locationTypes: ['WAREHOUSE'], merchantLocationStatus: 'ENABLED' };
    const out = await runLogged<{ existed: boolean }>(
      { channelId: ch.channel.id, accountId: ctx.accountId, api: 'inventory', entityType: 'inventory_location', entityId: w.key, operation: 'createOrReplaceInventoryLocation', key: `location:${ctx.accountId}:${w.key}`, request: body },
      async () => {
        const existed = await listing.getInventoryLocation(ctx, w.key);
        if (!existed) await listing.createOrReplaceInventoryLocation(ctx, w.key, body);
        return { existed: !!existed };
      },
      {
        mode,
        reconcile: async () => ((await listing.getInventoryLocation(ctx, w.key)) ? { done: true, result: { existed: true } } : { done: false }),
      },
    );
    if (out.status === 'dry_run') {
      results.push({ key: w.key, kind: w.kind, refId: w.refId, name: w.name, outcome: 'dry_run' });
      continue;
    }
    keys[w.kind][w.refId] = w.key;
    results.push({ key: w.key, kind: w.kind, refId: w.refId, name: w.name, outcome: out.skipped || out.result.existed ? 'existing' : 'created' });
  }
  if (mode === 'live') await patchChannelConfig(ch.channel.id, { locationKeys: keys });
  return results;
}
