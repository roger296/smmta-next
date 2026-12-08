/**
 * The listing engine's decision for one product (docs/ebay/SPEC.md § Listing
 * engine). Pure, given the facts and the channel context: scope, mode, rules
 * (with hysteresis), the 30-day out-of-stock end, readiness, and the listing
 * content with its hash. The evaluate job applies the decisions; the publish
 * job rebuilds the content from fresh facts and sends it.
 */
import { createHash } from 'node:crypto';
import type { EbayInventoryItem, EbayItemAspect, EbayOfferInput } from '../../integrations/ebay/index.js';
import type { CategoryMapRow } from './categories.service.js';
import { mapSize } from './categories.service.js';
import { aspectsFor, cutTitle, imageUrls, sanitiseHtml, validGtin } from './content.js';
import { resolveFromRows, type DeliveryCostRow } from './delivery-costs.service.js';
import type { EbayChannel } from './ebay-channels.js';
import type { ListingState } from './lifecycle.js';
import { isLive } from './lifecycle.js';
import type { ProductFacts } from './listing-facts.js';
import { ebayQuantity, type StockSource } from './quantity.js';
import { formatReason, readinessReasons } from './readiness.js';
import { evaluateRules, type ListingRule } from './rules.js';
import { resolveScope, type ScopeEntry } from './scope.js';
import type { LocationKeys } from './setup.service.js';
import { ebaySkuFor } from './site-profile.js';

export interface EngineContext {
  channel: EbayChannel;
  scope: ScopeEntry[];
  rules: ListingRule[];
  deliveryRows: DeliveryCostRow[];
  categoryMaps: Map<string, CategoryMapRow>;
  locationKeys: LocationKeys;
  /** Origin that relative image paths (uploads) are served from. */
  publicImageBase: string;
  /** Each drop-ship supplier's dispatch time in days (decision B12). */
  supplierHandlingDays: Map<string, number>;
  now: Date;
}

export interface ExistingListing {
  id: string;
  status: ListingState;
  desiredState: 'listed' | 'ended';
  ebayListingId: string | null;
  publishedHash: string | null;
  contentHash: string | null;
  outOfStockSince: Date | null;
}

export interface ListingContent {
  sku: string;
  inventoryItem: EbayInventoryItem;
  offer: EbayOfferInput;
  hash: string;
  quantity: number;
  price: number;
  source: StockSource;
  deliveryCostId: string;
  ebayCategoryId: string;
}

export type Decision =
  | { kind: 'none' }
  | { kind: 'not_eligible'; reason: string }
  | { kind: 'end'; reason: string }
  | { kind: 'not_ready'; reasons: string[]; keepLive: boolean }
  | { kind: 'publish'; content: ListingContent; reason: string }
  | { kind: 'unchanged'; content: ListingContent; status: 'active' | 'out_of_stock'; outOfStockSince: Date | null };

export interface DecideOptions {
  /** "List now": rules are not consulted (scope, mode Never, stock and readiness still are). */
  force?: boolean;
}

/** The quantity for a product on this channel, with the product's own cap and buffer when set. */
export function quantityFor(f: ProductFacts, ch: EbayChannel): number {
  return ebayQuantity({
    warehouseFreeStock: f.warehouseFreeStock,
    supplierFreeStock: f.supplierFreeStock,
    cap: f.quantityCap ?? ch.settings.quantityCap,
    warehouseBuffer: f.stockBuffer ?? ch.settings.warehouseBuffer,
    dropshipBuffer: f.stockBuffer ?? ch.settings.dropshipBuffer,
  });
}

/**
 * Where a listing ships from: the warehouse while it has stock, else a
 * supplier with stock. With none anywhere, a product with a drop-ship supplier
 * counts as drop-ship and any other as warehouse, so an out-of-stock listing
 * keeps the postage and location it had.
 */
export function contentSource(f: Pick<ProductFacts, 'warehouseFreeStock' | 'supplierFreeStock' | 'dropshipSupplierIds'>): StockSource {
  if (f.warehouseFreeStock > 0) return 'WAREHOUSE';
  if (f.supplierFreeStock > 0) return 'SUPPLIER';
  return f.dropshipSupplierIds.length ? 'SUPPLIER' : 'WAREHOUSE';
}

export interface BuiltContent {
  content: ListingContent | null;
  reasons: string[];
}

/** Builds the single-listing content, or the reasons it cannot be built. */
export function buildSingleContent(f: ProductFacts, ctx: EngineContext): BuiltContent {
  const ch = ctx.channel;
  const profile = ch.profile;
  const sku = f.stockCode?.trim() ? ebaySkuFor(f.stockCode.trim(), profile) : null;
  const source = contentSource(f);
  const supplierId = source === 'SUPPLIER' ? (f.bestSupplier?.supplierId ?? f.dropshipSupplierIds[0] ?? null) : null;
  const delivery =
    source === 'SUPPLIER'
      ? supplierId
        ? resolveFromRows(ctx.deliveryRows, { weight: f.weight }, { kind: 'SUPPLIER', supplierId })
        : ({ ok: false, reason: 'supplier has no cost' } as const)
      : resolveFromRows(ctx.deliveryRows, { weight: f.weight }, { kind: 'WAREHOUSE' });
  const map = f.categoryId ? ctx.categoryMaps.get(f.categoryId) : undefined;
  const aspectList = (map?.aspects as EbayItemAspect[] | null) ?? null;
  const size = f.attributes?.size ?? f.attributes?.Size ?? null;
  const mappedSize = map && size ? mapSize(map, size) : null;
  const aspects = map
    ? aspectsFor(
        { brand: f.brand, mpn: f.mpn, ean: f.ean, attributes: f.attributes },
        { defaultAspects: map.defaultAspects, aspectNames: (aspectList ?? []).map((a) => a.name), sizeAspectName: map.sizeAspectName },
        (s) => mapSize(map, s),
      )
    : {};
  const missingAspects = aspectList ? aspectList.filter((a) => a.required && !(aspects[a.name]?.length)).map((a) => a.name) : [];
  const title = cutTitle(f.name, profile.maxTitleLength);
  const description = sanitiseHtml(f.description);
  const images = imageUrls(f.images, ctx.publicImageBase);
  const locationKey = source === 'SUPPLIER' ? (supplierId ? ctx.locationKeys.supplier[supplierId] : undefined) : Object.values(ctx.locationKeys.warehouse)[0];
  const channelProblems: string[] = [];
  if (!ch.settings.paymentPolicyId) channelProblems.push('no payment policy chosen on the Connection screen');
  if (!ch.settings.returnPolicyId) channelProblems.push('no returns policy chosen on the Connection screen');
  if (!locationKey) channelProblems.push(source === 'SUPPLIER' ? 'no eBay stock location for the supplier' : 'no eBay stock location for the warehouse');

  const reasons = readinessReasons({
    checks: profile.readinessChecks,
    stockCode: f.stockCode,
    sku,
    skuDuplicate: f.skuDuplicate,
    maxSkuLength: profile.maxSkuLength,
    images,
    brand: f.brand,
    ean: f.ean,
    mpn: f.mpn,
    deliveryProblem: delivery.ok ? null : delivery.reason,
    categoryMapped: !!map,
    missingAspects: map && !aspectList ? ['(item specifics not fetched yet: open the category on the Categories screen)'] : missingAspects,
    title,
    description,
    price: f.price,
    cost: f.cost,
    minMarginPercent: ch.settings.minMarginPercent,
    vatRatePercent: profile.vat.standardRatePercent,
    size,
    sizeMapped: !size || !!mappedSize,
    channelProblems,
  }).map(formatReason);

  if (reasons.length || !sku || !delivery.ok || !map || f.price === null) return { content: null, reasons };

  const quantity = quantityFor(f, ch);
  const weight = f.weight ? Number(f.weight) : null;
  const inventoryItem: EbayInventoryItem = {
    condition: map.condition,
    availability: { shipToLocationAvailability: { quantity } },
    ...(weight && weight > 0 ? { packageWeightAndSize: { weight: { unit: 'KILOGRAM' as const, value: weight } } } : {}),
    product: {
      title,
      description,
      brand: f.brand ?? undefined,
      mpn: f.mpn ?? undefined,
      ...(validGtin(f.ean) ? { ean: [validGtin(f.ean)!] } : {}),
      imageUrls: images,
      aspects,
    },
  };
  const offer: EbayOfferInput = {
    sku,
    marketplaceId: profile.marketplaceId,
    format: 'FIXED_PRICE',
    availableQuantity: quantity,
    categoryId: map.ebayCategoryId,
    listingDescription: description,
    listingPolicies: { fulfillmentPolicyId: delivery.row.fulfilmentPolicyId ?? undefined, paymentPolicyId: ch.settings.paymentPolicyId ?? undefined, returnPolicyId: ch.settings.returnPolicyId ?? undefined },
    merchantLocationKey: locationKey,
    pricingSummary: { price: { value: f.price.toFixed(2), currency: profile.currency } },
  };
  if (!delivery.row.fulfilmentPolicyId) {
    return { content: null, reasons: ['delivery_cost: the delivery cost has not been sent to eBay yet (push it on the Delivery costs page)'] };
  }
  // The hash covers what a revision would change; quantity and price travel by the stock sync.
  const hashed = {
    item: { ...inventoryItem, availability: undefined },
    offer: { ...offer, availableQuantity: undefined, pricingSummary: undefined },
  };
  const hash = createHash('sha256').update(JSON.stringify(hashed)).digest('hex');
  return {
    content: { sku, inventoryItem, offer, hash, quantity, price: f.price, source, deliveryCostId: delivery.row.id, ebayCategoryId: map.ebayCategoryId },
    reasons: [],
  };
}

export function decideSingle(f: ProductFacts | undefined, existing: ExistingListing | undefined, ctx: EngineContext, opts: DecideOptions = {}): Decision {
  // Live on eBay whenever eBay holds an item number for it and it has not been
  // ended, whatever its last status: a refused revision (Error) or a queued
  // change leaves the listing up, and it must still be withdrawn or kept in step.
  const live = !!existing && (isLive(existing.status) || (!!existing.ebayListingId && existing.status !== 'ended'));
  const pendingListing = !!existing && existing.status === 'queued' && existing.desiredState === 'listed';
  const goAway = (reason: string): Decision =>
    live || pendingListing ? { kind: 'end', reason } : existing && existing.status !== 'ended' && existing.status !== 'not_eligible' ? { kind: 'not_eligible', reason } : { kind: 'none' };

  if (!f || f.deleted) return goAway('product deleted');
  const scope = resolveScope(f, ctx.scope);
  if (!scope.inScope) return goAway(scope.action === 'exclude' ? `excluded from scope (${scope.level})` : 'not in scope');
  if (f.mode === 'never') return goAway('listing mode is Never');

  const days = ctx.channel.settings.outOfStockEndDays;
  if (live && existing?.outOfStockSince && ctx.now.getTime() - existing.outOfStockSince.getTime() >= days * 86_400_000) {
    return { kind: 'end', reason: `out of stock for ${days} days` };
  }

  const hasStock = f.warehouseFreeStock > 0 || f.supplierFreeStock > 0;
  let eligible: boolean;
  let why: string;
  if (f.mode === 'always' || opts.force) {
    eligible = hasStock || live;
    why = f.mode === 'always' ? 'listing mode is Always' : 'listed by hand';
    if (!eligible) why = 'no stock';
  } else {
    const outcome = evaluateRules(ctx.rules, {
      warehouseFreeStock: f.warehouseFreeStock,
      supplierFreeStock: f.supplierFreeStock,
      price: f.price,
      supplierSnapshotAgeHours: f.supplierSnapshotAgeHours,
      storeChannelIds: f.storeChannelIds,
      supplierIds: f.supplierIds,
      categoryIds: f.categoryIds,
      brand: f.brand,
      alreadyListed: live,
    });
    eligible = outcome.passes;
    why = outcome.reason;
  }
  if (!eligible) return goAway(why);

  const built = buildSingleContent(f, ctx);
  if (!built.content) return { kind: 'not_ready', reasons: built.reasons, keepLive: live };
  const c = built.content;
  const changed = !existing || existing.publishedHash !== c.hash;
  const needsPublish =
    !existing ||
    existing.status === 'not_eligible' ||
    existing.status === 'not_ready' ||
    existing.status === 'ended' ||
    existing.desiredState === 'ended' ||
    (existing.status === 'error' && existing.contentHash !== c.hash) ||
    (existing.status === 'queued' && !existing.ebayListingId) ||
    (live && changed);
  if (needsPublish) return { kind: 'publish', content: c, reason: why };
  if (existing.status === 'error' || existing.status === 'queued') return { kind: 'none' };
  const status = c.quantity > 0 ? 'active' : 'out_of_stock';
  return { kind: 'unchanged', content: c, status, outOfStockSince: status === 'out_of_stock' ? (existing.outOfStockSince ?? ctx.now) : null };
}
