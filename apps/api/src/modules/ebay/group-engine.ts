/**
 * Variation listings (docs/ebay/SPEC.md § Variation listings; decisions B15,
 * B18). Pure, given facts and context.
 *
 *  - A group becomes one eBay listing through an inventory item group: one
 *    inventory item and offer per variant, the group record with the shared
 *    item specifics, the varying ones from `attribute_axes`, pictures varying
 *    by colour.
 *  - The group is listed when at least one in-scope variant passes the rules.
 *    In-scope variants below threshold are included at quantity zero so the
 *    grid is complete. A variant out of scope, set to Never, priced outside
 *    every rule, or failing a check (an unmapped size, say) is left out.
 *  - A product with no group, or a group with one eligible member when first
 *    listed, is a single listing. Once a group listing exists it stays one.
 *    Members already listed singly are not converted silently: while any has a
 *    live single listing, the group stays as single listings.
 *  - More variants than the site's cap: split by colour into several
 *    listings, deterministically, and stable: a colour already on a listing
 *    stays there; a new colour fills the first listing with room.
 *  - One postage policy per listing: the slower (then dearer) source.
 */
import { createHash } from 'node:crypto';
import type { EbayInventoryItemGroup, EbayItemAspect } from '../../integrations/ebay/index.js';
import { compareSizes } from '../storefront/sizes.js';
import { mapSize } from './categories.service.js';
import { cutTitle, imageUrls, sanitiseHtml } from './content.js';
import type { DeliveryCostRow } from './delivery-costs.service.js';
import { isLive, type ListingState } from './lifecycle.js';
import type { ListingFactsGroup } from './group-facts.js';
import { buildSingleContent, type EngineContext, type ListingContent } from './listing-engine.js';
import type { ProductFacts } from './listing-facts.js';
import { evaluateRules } from './rules.js';
import { resolveScope } from './scope.js';

export interface ExistingGroupListing {
  id: string;
  splitKey: string;
  status: ListingState;
  desiredState: 'listed' | 'ended';
  ebayListingId: string | null;
  publishedHash: string | null;
  contentHash: string | null;
  outOfStockSince: Date | null;
  /** Live items on this listing: productId → splitKey (this listing's) */
  productIds: string[];
}

export interface VariantPlan {
  productId: string;
  colour: string | null;
  axisValues: Record<string, string>;
  content: ListingContent;
}

export interface PartPlan {
  splitKey: string;
  listingId: string | null;
  inventoryItemGroupKey: string;
  group: EbayInventoryItemGroup;
  variants: VariantPlan[];
  /** Products whose items this listing must drop (left the group, scope or readiness). */
  removals: string[];
  hash: string;
  quantity: number;
  deliveryCostId: string;
  ebayCategoryId: string;
}

export type PartDecision =
  | { kind: 'publish'; plan: PartPlan; reason: string }
  | { kind: 'unchanged'; plan: PartPlan; status: 'active' | 'out_of_stock'; outOfStockSince: Date | null }
  | { kind: 'end'; listingId: string; splitKey: string; reason: string }
  | { kind: 'not_ready'; listingId: string | null; splitKey: string; reasons: string[]; keepLive: boolean }
  | { kind: 'none'; listingId: string | null; splitKey: string };

export type GroupDecision = { mode: 'singles'; reason: string } | { mode: 'group'; parts: PartDecision[] };

export interface GroupInput {
  group: ListingFactsGroup;
  members: ProductFacts[];
  /** Live single listings of members, by product id. */
  liveSingles: Set<string>;
  /** Products with a live item on a listing other than this group's (moving in from elsewhere). */
  elsewhere: Set<string>;
  groupListings: ExistingGroupListing[];
}

const COLOUR_KEYS = ['colour', 'color'];

function attr(f: ProductFacts, axis: string): string | null {
  const a = f.attributes ?? {};
  const key = Object.keys(a).find((k) => k.toLowerCase() === axis.toLowerCase() || (COLOUR_KEYS.includes(axis.toLowerCase()) && COLOUR_KEYS.includes(k.toLowerCase())));
  const v = key ? a[key] : null;
  return v && String(v).trim() ? String(v).trim() : null;
}

/** The site's aspect name for one of our axes. */
export function aspectNameFor(axis: string, aspectNames: string[], sizeAspectName: string | null): string {
  if (/^size$/i.test(axis)) return sizeAspectName ?? aspectNames.find((n) => /\bsize\b/i.test(n)) ?? 'Size';
  if (COLOUR_KEYS.includes(axis.toLowerCase())) return aspectNames.find((n) => /^colou?r$/i.test(n)) ?? 'Colour';
  return aspectNames.find((n) => n.toLowerCase() === axis.toLowerCase()) ?? axis.charAt(0).toUpperCase() + axis.slice(1);
}

/** True when some active rule's price bounds allow this price (stock aside). */
export function priceAllowed(ctx: EngineContext, price: number | null): boolean {
  if (price === null || !(price > 0)) return false;
  const active = ctx.rules.filter((r) => r.isActive);
  if (active.length === 0) return false;
  return active.some((r) => (r.maxPrice === null || price < r.maxPrice) && (r.minPrice === null || price >= r.minPrice));
}

function memberPassesRules(f: ProductFacts, ctx: EngineContext, alreadyListed: boolean): boolean {
  if (f.mode === 'always') return f.warehouseFreeStock > 0 || f.supplierFreeStock > 0 || alreadyListed;
  return evaluateRules(ctx.rules, {
    warehouseFreeStock: f.warehouseFreeStock,
    supplierFreeStock: f.supplierFreeStock,
    price: f.price,
    supplierSnapshotAgeHours: f.supplierSnapshotAgeHours,
    storeChannelIds: f.storeChannelIds,
    supplierIds: f.supplierIds,
    categoryIds: f.categoryIds,
    brand: f.brand,
    alreadyListed,
  }).passes;
}

/**
 * Splits variants into parts of at most `cap`, by colour, keeping colours where
 * they already are. Returns splitKey → variants. The first part's key is ''.
 */
export function splitByColour<T extends { productId: string; colour: string | null }>(variants: T[], cap: number, existing: Map<string, string>): Map<string, T[]> {
  const byColour = new Map<string, T[]>();
  for (const v of variants) {
    const c = v.colour ?? '';
    byColour.set(c, [...(byColour.get(c) ?? []), v]);
  }
  if (variants.length <= cap && [...new Set(existing.values())].every((k) => k === '')) return new Map([['', variants]]);
  const parts = new Map<string, T[]>();
  const keyOf = (i: number) => (i === 0 ? '' : `p${i + 1}`);
  // Colours already placed stay in their part.
  const colourHome = new Map<string, string>();
  for (const v of variants) {
    const home = existing.get(v.productId);
    if (home !== undefined && !colourHome.has(v.colour ?? '')) colourHome.set(v.colour ?? '', home);
  }
  const colours = [...byColour.keys()].sort((a, b) => a.localeCompare(b));
  for (const c of colours) {
    const home = colourHome.get(c);
    if (home !== undefined) parts.set(home, [...(parts.get(home) ?? []), ...byColour.get(c)!]);
  }
  for (const c of colours) {
    if (colourHome.has(c)) continue;
    const vs = byColour.get(c)!;
    let i = 0;
    for (;;) {
      const k = keyOf(i);
      const cur = parts.get(k) ?? [];
      if (cur.length + vs.length <= cap || (cur.length === 0 && vs.length > cap)) {
        parts.set(k, [...cur, ...vs]);
        break;
      }
      i++;
    }
  }
  return parts;
}

function chooseDelivery(rows: DeliveryCostRow[], variants: VariantPlan[], ctx: EngineContext): { row: DeliveryCostRow; days: number } | null {
  let best: { row: DeliveryCostRow; days: number } | null = null;
  for (const v of variants) {
    const row = rows.find((r) => r.id === v.content.deliveryCostId);
    if (!row) continue;
    const days = row.kind === 'supplier' ? (ctx.supplierHandlingDays.get(row.supplierId!) ?? 5) : ctx.channel.settings.warehouseHandlingDays;
    if (!best || days > best.days || (days === best.days && Number(row.cost) > Number(best.row.cost))) best = { row, days };
  }
  return best;
}

export function groupItemKey(groupId: string, splitKey: string): string {
  return splitKey ? `${groupId}-${splitKey}` : groupId;
}

export function decideGroup(input: GroupInput, ctx: EngineContext, opts: { force?: boolean } = {}): GroupDecision {
  const { group, members, groupListings } = input;
  const ch = ctx.channel;
  const liveGroup = groupListings.filter((g) => isLive(g.status) || (!!g.ebayListingId && g.status !== 'ended'));
  const hasGroupListing = groupListings.some((g) => g.status !== 'ended' || !!g.ebayListingId);

  // Which members could appear at all, and which pass the rules.
  const onThisGroup = new Set(groupListings.flatMap((g) => g.productIds));
  const candidates = members.filter((f) => !f.deleted && resolveScope(f, ctx.scope).inScope && f.mode !== 'never' && priceAllowed(ctx, f.price));
  const passing = candidates.filter((f) => opts.force || memberPassesRules(f, ctx, onThisGroup.has(f.productId)));

  if (!hasGroupListing) {
    if (!(group.attributeAxes ?? []).some(Boolean)) return { mode: 'singles', reason: 'the group has no variation axes: members are listed singly' };
    if (passing.length === 0) return { mode: 'singles', reason: 'no member meets the rules' };
    if (members.some((m) => input.liveSingles.has(m.productId))) return { mode: 'singles', reason: 'members are already listed singly; not converted without a person' };
  }

  const axes = (group.attributeAxes ?? []).filter(Boolean);
  const firstCat = candidates.find((c) => c.categoryId)?.categoryId ?? members.find((m) => m.categoryId)?.categoryId ?? null;
  const map = firstCat ? ctx.categoryMaps.get(firstCat) : undefined;
  const aspectList = (map?.aspects as EbayItemAspect[] | null) ?? [];
  const aspectNames = aspectList.map((a) => a.name);

  const groupReasons: string[] = [];
  const title = cutTitle(group.name, ch.profile.maxTitleLength);
  const description = sanitiseHtml(group.longDescription || group.description || candidates.find((c) => c.description)?.description || null);
  if (!title) groupReasons.push('title: no group name');
  if (!description) groupReasons.push('description: no description for the group');
  if (!map) groupReasons.push('category: category not mapped to eBay');
  if (axes.length === 0) groupReasons.push('category: the group has no variation axes (size, colour)');

  // Variant plans.
  const variants: VariantPlan[] = [];
  for (const f of candidates) {
    if (input.elsewhere.has(f.productId) && !onThisGroup.has(f.productId)) continue; // still on its old listing
    if (input.liveSingles.has(f.productId)) continue; // stays single
    const built = buildSingleContent(f, ctx);
    if (!built.content) continue;
    const axisValues: Record<string, string> = {};
    let ok = true;
    for (const axis of axes) {
      const raw = attr(f, axis);
      if (!raw) {
        ok = false;
        break;
      }
      const value = /^size$/i.test(axis) ? (map ? mapSize(map, raw) : null) : raw;
      if (!value) {
        ok = false;
        break;
      }
      axisValues[aspectNameFor(axis, aspectNames, map?.sizeAspectName ?? null)] = value;
    }
    if (!ok) continue;
    const content = built.content;
    content.inventoryItem.product = { ...content.inventoryItem.product, aspects: { ...(content.inventoryItem.product?.aspects ?? {}), ...Object.fromEntries(Object.entries(axisValues).map(([k, v]) => [k, [v]])) } };
    variants.push({ productId: f.productId, colour: attr(f, 'colour'), axisValues, content });
  }

  // First listing: a group needs at least two variants that could go on it;
  // with one, that product is listed singly.
  // Members still on another listing (moving between groups) will join on a
  // later pass, so they count towards that minimum instead of making the group
  // list its other member singly in the meantime.
  const movers = candidates.filter((f) => input.elsewhere.has(f.productId) && !onThisGroup.has(f.productId) && !input.liveSingles.has(f.productId)).length;
  if (!hasGroupListing && variants.length + movers < 2) return { mode: 'singles', reason: 'one eligible member: listed singly' };
  const listedWanted = passing.length > 0 || liveGroup.length > 0;
  const existingHome = new Map<string, string>();
  for (const g of groupListings) for (const p of g.productIds) existingHome.set(p, g.splitKey);
  const parts = splitByColour(variants, ch.profile.variationCap, existingHome);

  const decisions: PartDecision[] = [];
  const seenKeys = new Set<string>();
  for (const [splitKey, vs] of parts) {
    seenKeys.add(splitKey);
    const existing = groupListings.find((g) => g.splitKey === splitKey);
    const live = !!existing && (isLive(existing.status) || (!!existing.ebayListingId && existing.status !== 'ended'));
    if (!listedWanted || vs.length === 0) {
      decisions.push(live ? { kind: 'end', listingId: existing!.id, splitKey, reason: vs.length ? 'no variant meets the rules' : 'no variant left' } : { kind: 'none', listingId: existing?.id ?? null, splitKey });
      continue;
    }
    if (groupReasons.length || !map) {
      decisions.push({ kind: 'not_ready', listingId: existing?.id ?? null, splitKey, reasons: groupReasons, keepLive: live });
      continue;
    }
    const delivery = chooseDelivery(ctx.deliveryRows, vs, ctx);
    if (!delivery?.row.fulfilmentPolicyId) {
      decisions.push({ kind: 'not_ready', listingId: existing?.id ?? null, splitKey, reasons: ['delivery_cost: no delivery cost on eBay for this group'], keepLive: live });
      continue;
    }
    // One postage policy and location for the whole listing.
    const location = vs.find((v) => v.content.deliveryCostId === delivery.row.id)?.content.offer.merchantLocationKey;
    for (const v of vs) {
      v.content.offer = { ...v.content.offer, listingDescription: description, listingPolicies: { ...v.content.offer.listingPolicies, fulfillmentPolicyId: delivery.row.fulfilmentPolicyId }, merchantLocationKey: location ?? v.content.offer.merchantLocationKey };
    }
    const sorted = [...vs].sort((a, b) => (a.colour ?? '').localeCompare(b.colour ?? '') || compareSizes(Object.values(a.axisValues)[0] ?? '', Object.values(b.axisValues)[0] ?? ''));
    const specifications = Object.keys(sorted[0]!.axisValues).map((name) => {
      const values = [...new Set(sorted.map((v) => v.axisValues[name]!))];
      return { name, values: /size/i.test(name) ? values.sort(compareSizes) : values.sort((a, b) => a.localeCompare(b)) };
    });
    const colourAspect = axes.some((a) => COLOUR_KEYS.includes(a.toLowerCase())) ? aspectNameFor('colour', aspectNames, null) : null;
    const shared: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(map.defaultAspects)) if (v.length) shared[k] = [...v];
    const brands = [...new Set(vs.map((v) => v.content.inventoryItem.product?.brand).filter((b): b is string => !!b))];
    if (brands.length === 1) shared[aspectNames.find((n) => /^brand$/i.test(n)) ?? 'Brand'] = [brands[0]!];
    const images = imageUrls([group.heroImageUrl, ...(group.galleryImageUrls ?? []), ...sorted.flatMap((v) => v.content.inventoryItem.product?.imageUrls ?? [])], ctx.publicImageBase);
    const groupPayload: EbayInventoryItemGroup = {
      title,
      description,
      imageUrls: images,
      aspects: shared,
      variantSKUs: sorted.map((v) => v.content.sku),
      variesBy: { specifications, ...(colourAspect ? { aspectsImageVariesBy: [colourAspect] } : {}) },
    };
    const removals = (existing?.productIds ?? []).filter((p) => !vs.some((v) => v.productId === p));
    const hash = createHash('sha256')
      .update(JSON.stringify({ g: groupPayload, v: sorted.map((v) => v.content.hash + JSON.stringify(v.content.offer.listingPolicies) + (v.content.offer.merchantLocationKey ?? '')), r: removals }))
      .digest('hex');
    const quantity = sorted.reduce((n, v) => n + v.content.quantity, 0);
    const plan: PartPlan = {
      splitKey,
      listingId: existing?.id ?? null,
      inventoryItemGroupKey: groupItemKey(group.id, splitKey),
      group: groupPayload,
      variants: sorted,
      removals,
      hash,
      quantity,
      deliveryCostId: delivery.row.id,
      ebayCategoryId: map.ebayCategoryId,
    };
    const days = ch.settings.outOfStockEndDays;
    if (live && existing?.outOfStockSince && ctx.now.getTime() - existing.outOfStockSince.getTime() >= days * 86_400_000) {
      decisions.push({ kind: 'end', listingId: existing.id, splitKey, reason: `out of stock for ${days} days` });
      continue;
    }
    const needsPublish =
      !existing ||
      ['not_eligible', 'not_ready', 'ended'].includes(existing.status) ||
      existing.desiredState === 'ended' ||
      (existing.status === 'error' && existing.contentHash !== hash) ||
      (existing.status === 'queued' && !existing.ebayListingId) ||
      (live && existing.publishedHash !== hash);
    if (needsPublish) decisions.push({ kind: 'publish', plan, reason: 'variation listing' });
    else if (existing.status === 'error' || existing.status === 'queued') decisions.push({ kind: 'none', listingId: existing.id, splitKey });
    else {
      const status = quantity > 0 ? 'active' : 'out_of_stock';
      decisions.push({ kind: 'unchanged', plan, status, outOfStockSince: status === 'out_of_stock' ? (existing.outOfStockSince ?? ctx.now) : null });
    }
  }
  // Parts that no longer exist (all their colours left): end them.
  for (const g of groupListings) {
    if (seenKeys.has(g.splitKey)) continue;
    const live = isLive(g.status) || (!!g.ebayListingId && g.status !== 'ended');
    if (live) decisions.push({ kind: 'end', listingId: g.id, splitKey: g.splitKey, reason: 'no variant left' });
  }
  return { mode: 'group', parts: decisions };
}
