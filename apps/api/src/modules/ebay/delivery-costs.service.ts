/**
 * The Delivery costs page (docs/ebay/SPEC.md § Delivery charges; decisions B3,
 * B12). Two kinds of row, both keyed by channel, destination and currency:
 *
 *  - weight_band: warehouse stock, the band whose upper limit covers the
 *    product's weight; optional cost for each additional item.
 *  - supplier: drop-ship, one cost per order for each supplier.
 *
 * Supplier rows are offered prefilled from `suppliers.delivery_charge_gbp`
 * (the shops' charge) but stored only here: changing the eBay cost never
 * touches the shop's, and the reverse.
 *
 * Each row becomes one eBay postage (fulfilment) policy: flat cost, domestic
 * only, dispatch time from B12. Pushing an unchanged row makes no call.
 */
import { createHash } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { channelDeliveryCosts, suppliers } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { getEbay, type EbayFulfillmentPolicyInput } from '../../integrations/ebay/index.js';
import { callContext, loadEbayChannel, type EbayChannel } from './ebay-channels.js';
import { outboundMode } from './guard.js';
import { runLogged } from './sync-log.js';
import { getEbayTokens } from './token.service.js';

export type DeliveryCostRow = typeof channelDeliveryCosts.$inferSelect;

export class DeliveryCostValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeliveryCostValidationError';
  }
}

const money = (v: string | number): string => {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) throw new DeliveryCostValidationError(`"${v}" is not an amount`);
  return n.toFixed(2);
};

function assertPositive(label: string, v: string | number | null | undefined, allowZero = false): void {
  if (v === null || v === undefined || v === '') return;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) {
    throw new DeliveryCostValidationError(`${label} must be ${allowZero ? 'zero or more' : 'more than zero'}`);
  }
}

export interface BandInput {
  maxWeightKg: string | number;
  cost: string | number;
  additionalItemCost?: string | number | null;
}

/** Bands must ascend strictly by weight (no two with the same limit) with positive amounts. */
export function validateBands(bands: BandInput[]): void {
  let prev = -Infinity;
  bands.forEach((b, i) => {
    const w = Number(b.maxWeightKg);
    if (!Number.isFinite(w) || w <= 0) throw new DeliveryCostValidationError(`Band ${i + 1}: the weight limit must be more than zero`);
    if (w <= prev) throw new DeliveryCostValidationError(`Band ${i + 1}: weight limits must go up from one band to the next (${w} kg after ${prev} kg)`);
    prev = w;
    assertPositive(`Band ${i + 1}: cost`, b.cost);
    if (b.cost === undefined || b.cost === null || b.cost === '') throw new DeliveryCostValidationError(`Band ${i + 1}: cost is required`);
    assertPositive(`Band ${i + 1}: each additional item`, b.additionalItemCost, true);
  });
}

function scopeOf(ch: EbayChannel, destination?: string) {
  return { channelId: ch.channel.id, destination: destination ?? ch.profile.homeCountry, currency: ch.profile.currency };
}

export interface SupplierCostView {
  supplierId: string;
  supplierName: string;
  rowId: string | null;
  cost: string | null;
  /** The shops' delivery charge, offered as the starting value. */
  shopCharge: string | null;
  dispatchDays: number;
  fulfilmentPolicyId: string | null;
  lastError: string | null;
}

export interface DeliveryCostsView {
  channelId: string;
  destination: string;
  currency: string;
  bands: DeliveryCostRow[];
  suppliers: SupplierCostView[];
}

export class DeliveryCostsService {
  async list(channelId: string, destination?: string): Promise<DeliveryCostsView> {
    const ch = await loadEbayChannel(channelId);
    const scope = scopeOf(ch, destination);
    const db = getDb();
    const rows = await db
      .select()
      .from(channelDeliveryCosts)
      .where(and(eq(channelDeliveryCosts.channelId, scope.channelId), eq(channelDeliveryCosts.destination, scope.destination), isNull(channelDeliveryCosts.deletedAt)))
      .orderBy(asc(channelDeliveryCosts.maxWeightKg));
    const dropship = await db
      .select({ id: suppliers.id, name: suppliers.name, charge: suppliers.deliveryChargeGbp, sla: suppliers.dispatchSlaMaxDays })
      .from(suppliers)
      .where(and(eq(suppliers.isDropshipActive, true), isNull(suppliers.deletedAt)))
      .orderBy(asc(suppliers.name));
    return {
      channelId: scope.channelId,
      destination: scope.destination,
      currency: scope.currency,
      bands: rows.filter((r) => r.kind === 'weight_band'),
      suppliers: dropship.map((s) => {
        const row = rows.find((r) => r.kind === 'supplier' && r.supplierId === s.id);
        return {
          supplierId: s.id,
          supplierName: s.name,
          rowId: row?.id ?? null,
          cost: row?.cost ?? null,
          shopCharge: s.charge,
          dispatchDays: s.sla ?? 5,
          fulfilmentPolicyId: row?.fulfilmentPolicyId ?? null,
          lastError: row?.lastError ?? null,
        };
      }),
    };
  }

  /** Add or change one weight band. The whole set must still ascend without overlap. */
  async saveBand(channelId: string, input: BandInput & { id?: string }, destination?: string): Promise<DeliveryCostRow> {
    const ch = await loadEbayChannel(channelId);
    const scope = scopeOf(ch, destination);
    const current = (await this.list(channelId, scope.destination)).bands;
    const next = current
      .filter((b) => b.id !== input.id)
      .map((b): BandInput => ({ maxWeightKg: b.maxWeightKg!, cost: b.cost, additionalItemCost: b.additionalItemCost }))
      .concat([{ maxWeightKg: input.maxWeightKg, cost: input.cost, additionalItemCost: input.additionalItemCost ?? null }])
      .sort((a, b) => Number(a.maxWeightKg) - Number(b.maxWeightKg));
    validateBands(next);
    const values = {
      maxWeightKg: Number(input.maxWeightKg).toFixed(3),
      cost: money(input.cost),
      additionalItemCost: input.additionalItemCost === null || input.additionalItemCost === undefined || input.additionalItemCost === '' ? null : money(input.additionalItemCost),
      updatedAt: new Date(),
    };
    const db = getDb();
    if (input.id) {
      const [row] = await db
        .update(channelDeliveryCosts)
        .set(values)
        .where(and(eq(channelDeliveryCosts.id, input.id), eq(channelDeliveryCosts.channelId, scope.channelId), eq(channelDeliveryCosts.kind, 'weight_band')))
        .returning();
      if (!row) throw new DeliveryCostValidationError('That weight band no longer exists');
      return row;
    }
    const [row] = await db
      .insert(channelDeliveryCosts)
      .values({ companyId: getSingletonCompanyId(), ...scope, kind: 'weight_band', ...values })
      .returning();
    return row!;
  }

  /** Replace every weight band at once (the page's bulk save), validated as a set in the order given. */
  async replaceBands(channelId: string, bands: BandInput[], destination?: string): Promise<DeliveryCostRow[]> {
    validateBands(bands);
    const ch = await loadEbayChannel(channelId);
    const scope = scopeOf(ch, destination);
    const db = getDb();
    const existing = (await this.list(channelId, scope.destination)).bands;
    return db.transaction(async (tx) => {
      const out: DeliveryCostRow[] = [];
      const keep = new Set<string>();
      for (const b of bands) {
        const w = Number(b.maxWeightKg).toFixed(3);
        const match = existing.find((e) => e.maxWeightKg === w);
        const values = { cost: money(b.cost), additionalItemCost: b.additionalItemCost == null || b.additionalItemCost === '' ? null : money(b.additionalItemCost), updatedAt: new Date() };
        if (match) {
          keep.add(match.id);
          const [row] = await tx.update(channelDeliveryCosts).set(values).where(eq(channelDeliveryCosts.id, match.id)).returning();
          out.push(row!);
        } else {
          const [row] = await tx.insert(channelDeliveryCosts).values({ companyId: getSingletonCompanyId(), ...scope, kind: 'weight_band', maxWeightKg: w, ...values }).returning();
          out.push(row!);
        }
      }
      for (const e of existing) {
        if (!keep.has(e.id)) await tx.update(channelDeliveryCosts).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(channelDeliveryCosts.id, e.id));
      }
      return out;
    });
  }

  /** Set a drop-ship supplier's cost per order. Writes only channel_delivery_costs. */
  async saveSupplierCost(channelId: string, supplierId: string, cost: string | number, destination?: string): Promise<DeliveryCostRow> {
    assertPositive('Cost per order', cost);
    const ch = await loadEbayChannel(channelId);
    const scope = scopeOf(ch, destination);
    const db = getDb();
    const [sup] = await db.select({ id: suppliers.id }).from(suppliers).where(eq(suppliers.id, supplierId));
    if (!sup) throw new DeliveryCostValidationError('Unknown supplier');
    const [existing] = await db
      .select()
      .from(channelDeliveryCosts)
      .where(and(eq(channelDeliveryCosts.channelId, scope.channelId), eq(channelDeliveryCosts.destination, scope.destination), eq(channelDeliveryCosts.kind, 'supplier'), eq(channelDeliveryCosts.supplierId, supplierId), isNull(channelDeliveryCosts.deletedAt)));
    if (existing) {
      const [row] = await db.update(channelDeliveryCosts).set({ cost: money(cost), updatedAt: new Date() }).where(eq(channelDeliveryCosts.id, existing.id)).returning();
      return row!;
    }
    const [row] = await db
      .insert(channelDeliveryCosts)
      .values({ companyId: getSingletonCompanyId(), ...scope, kind: 'supplier', supplierId, cost: money(cost) })
      .returning();
    return row!;
  }

  async remove(channelId: string, rowId: string): Promise<boolean> {
    const db = getDb();
    const rows = await db
      .update(channelDeliveryCosts)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(channelDeliveryCosts.id, rowId), eq(channelDeliveryCosts.channelId, channelId), isNull(channelDeliveryCosts.deletedAt)))
      .returning({ id: channelDeliveryCosts.id });
    return rows.length > 0;
  }
}

// ---------------------------------------------------------------------------
// Which cost a product gets
// ---------------------------------------------------------------------------

export type DeliveryCostReason = 'no weight' | 'above heaviest band' | 'no weight bands' | 'supplier has no cost';

export type ResolvedDeliveryCost = { ok: true; row: DeliveryCostRow } | { ok: false; reason: DeliveryCostReason };

/** Pure: the row covering a product, from rows already loaded for the channel and destination. */
export function resolveFromRows(
  rows: DeliveryCostRow[],
  product: { weight: string | null },
  source: { kind: 'WAREHOUSE' } | { kind: 'SUPPLIER'; supplierId: string },
): ResolvedDeliveryCost {
  if (source.kind === 'SUPPLIER') {
    const row = rows.find((r) => r.kind === 'supplier' && r.supplierId === source.supplierId && !r.deletedAt);
    return row ? { ok: true, row } : { ok: false, reason: 'supplier has no cost' };
  }
  const w = product.weight === null || product.weight === undefined || product.weight === '' ? NaN : Number(product.weight);
  if (!Number.isFinite(w) || w <= 0) return { ok: false, reason: 'no weight' };
  const bands = rows.filter((r) => r.kind === 'weight_band' && !r.deletedAt).sort((a, b) => Number(a.maxWeightKg) - Number(b.maxWeightKg));
  if (bands.length === 0) return { ok: false, reason: 'no weight bands' };
  const band = bands.find((b) => w <= Number(b.maxWeightKg));
  return band ? { ok: true, row: band } : { ok: false, reason: 'above heaviest band' };
}

export async function loadDeliveryRows(channelId: string, destination: string): Promise<DeliveryCostRow[]> {
  return getDb()
    .select()
    .from(channelDeliveryCosts)
    .where(and(eq(channelDeliveryCosts.channelId, channelId), eq(channelDeliveryCosts.destination, destination), isNull(channelDeliveryCosts.deletedAt)));
}

export async function resolveDeliveryCost(
  product: { weight: string | null },
  source: { kind: 'WAREHOUSE' } | { kind: 'SUPPLIER'; supplierId: string },
  channelId: string,
): Promise<ResolvedDeliveryCost> {
  const ch = await loadEbayChannel(channelId);
  return resolveFromRows(await loadDeliveryRows(channelId, ch.profile.homeCountry), product, source);
}

// ---------------------------------------------------------------------------
// The eBay postage policy for a row
// ---------------------------------------------------------------------------

export async function policyFor(ch: EbayChannel, row: DeliveryCostRow): Promise<EbayFulfillmentPolicyInput> {
  let name: string;
  let handlingDays: number;
  if (row.kind === 'supplier') {
    const [s] = await getDb().select({ name: suppliers.name, sla: suppliers.dispatchSlaMaxDays }).from(suppliers).where(eq(suppliers.id, row.supplierId!));
    name = `SMMTA ${s?.name ?? 'supplier'} per order`;
    handlingDays = s?.sla ?? 5;
  } else {
    name = `SMMTA up to ${Number(row.maxWeightKg)} kg`;
    handlingDays = ch.settings.warehouseHandlingDays;
  }
  const code = ch.settings.shippingServiceCode || ch.profile.shippingServiceCode;
  return {
    // eBay allows 64 characters. The row's short id keeps names unique (and the
    // reconcile step, which finds a policy by name, exact) however long the
    // supplier's name is.
    name: `${`${name} ${row.destination}`.slice(0, 55).trimEnd()} #${row.id.replace(/-/g, '').slice(0, 7)}`,
    marketplaceId: ch.profile.marketplaceId,
    description: `Created by SMMTA-NEXT for delivery cost row ${row.id}`,
    categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES' }],
    handlingTime: { unit: 'DAY', value: handlingDays },
    shippingOptions: [
      {
        optionType: 'DOMESTIC',
        costType: 'FLAT_RATE',
        shippingServices: [
          {
            shippingServiceCode: code,
            shippingCost: { value: row.cost, currency: row.currency },
            // Drop-ship: further units travel in the same parcel, so they cost nothing more.
            additionalShippingCost: { value: row.kind === 'supplier' ? '0.00' : (row.additionalItemCost ?? '0.00'), currency: row.currency },
            sortOrder: 1,
          },
        ],
      },
    ],
    globalShipping: false,
    localPickup: false,
  };
}

const hashOf = (p: EbayFulfillmentPolicyInput): string => createHash('sha256').update(JSON.stringify(p)).digest('hex');

export type PushOutcome = 'created' | 'updated' | 'unchanged' | 'dry_run';

/** Create or update the row's eBay postage policy. Unchanged rows make no call. */
export async function pushPolicy(rowId: string): Promise<PushOutcome> {
  const db = getDb();
  const [row] = await db.select().from(channelDeliveryCosts).where(eq(channelDeliveryCosts.id, rowId));
  if (!row || row.deletedAt) throw new DeliveryCostValidationError('That delivery cost no longer exists');
  const ch = await loadEbayChannel(row.channelId);
  const mode = outboundMode('setup', ch);
  const policy = await policyFor(ch, row);
  const hash = hashOf(policy);
  if (row.fulfilmentPolicyId && row.policyHash === hash) return 'unchanged';
  const ctx = callContext(ch);
  const listing = getEbay(getEbayTokens()).listing;
  const base = { channelId: ch.channel.id, accountId: ctx.accountId, api: 'account' as const, entityType: 'delivery_cost', entityId: row.id, request: policy };
  try {
    if (row.fulfilmentPolicyId) {
      const out = await runLogged({ ...base, operation: 'updateFulfillmentPolicy', key: `policy:update:${row.id}:${hash}` }, () => listing.updateFulfillmentPolicy(ctx, row.fulfilmentPolicyId!, policy), {
        mode,
        reconcile: async () => ({ done: false }),
      });
      if (out.status === 'dry_run') return 'dry_run';
      await db.update(channelDeliveryCosts).set({ policyHash: hash, policyPushedAt: new Date(), lastError: null, updatedAt: new Date() }).where(eq(channelDeliveryCosts.id, row.id));
      return 'updated';
    }
    const out = await runLogged<{ fulfillmentPolicyId: string }>(
      { ...base, operation: 'createFulfillmentPolicy', key: `policy:create:${row.id}` },
      () => listing.createFulfillmentPolicy(ctx, policy),
      {
        mode,
        reconcile: async () => {
          const found = (await listing.getFulfillmentPolicies(ctx)).find((p) => p.name === policy.name);
          return found ? { done: true, result: { fulfillmentPolicyId: found.fulfillmentPolicyId } } : { done: false };
        },
      },
    );
    if (out.status === 'dry_run') return 'dry_run';
    await db
      .update(channelDeliveryCosts)
      .set({ fulfilmentPolicyId: out.result.fulfillmentPolicyId, policyHash: hash, policyPushedAt: new Date(), lastError: null, updatedAt: new Date() })
      .where(eq(channelDeliveryCosts.id, row.id));
    return 'created';
  } catch (err) {
    await db.update(channelDeliveryCosts).set({ lastError: (err as Error).message.slice(0, 1000), updatedAt: new Date() }).where(eq(channelDeliveryCosts.id, row.id));
    throw err;
  }
}
