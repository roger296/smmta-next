/**
 * Readiness checks (docs/ebay/SPEC.md § Readiness checks; decisions B4, B15).
 * Pure: every failing reason is returned, so the Not ready list shows them all.
 * Which checks apply is the site profile's `readinessChecks`.
 */
import type { ReadinessCheck } from './site-profile.js';

export interface ReadinessInput {
  checks: readonly ReadinessCheck[];
  stockCode: string | null;
  sku: string | null;
  skuDuplicate: boolean;
  maxSkuLength: number;
  images: string[];
  brand: string | null;
  ean: string | null;
  mpn: string | null;
  /** null when the delivery cost resolved; else the reason it did not. */
  deliveryProblem: string | null;
  categoryMapped: boolean;
  missingAspects: string[];
  title: string;
  description: string;
  price: number | null;
  /** Cost ex VAT, when known. */
  cost: number | null;
  minMarginPercent: number | null;
  vatRatePercent: number;
  /** Our size value when the product has one; checked against `sizeMapped`. */
  size: string | null;
  sizeMapped: boolean;
  /** Channel set-up the listing needs: payment and returns policies, the location. */
  channelProblems: string[];
}

export interface NotReadyReason {
  check: ReadinessCheck | 'channel';
  message: string;
}

export function readinessReasons(i: ReadinessInput): NotReadyReason[] {
  const out: NotReadyReason[] = [];
  const on = (c: ReadinessCheck) => i.checks.includes(c);
  if (on('sku')) {
    if (!i.stockCode?.trim()) out.push({ check: 'sku', message: 'no stock code' });
    else if (i.sku && i.sku.length > i.maxSkuLength) out.push({ check: 'sku', message: `stock code longer than ${i.maxSkuLength} characters` });
    else if (i.skuDuplicate) out.push({ check: 'sku', message: 'stock code used by another product' });
  }
  if (on('image') && i.images.length === 0) out.push({ check: 'image', message: 'no image at a public https address' });
  if (on('identifiers')) {
    if (!i.brand?.trim()) out.push({ check: 'identifiers', message: 'no brand' });
    const ean = (i.ean ?? '').replace(/\s+/g, '');
    const validEan = /^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(ean);
    if (!validEan && !i.mpn?.trim()) out.push({ check: 'identifiers', message: 'no barcode (EAN) or manufacturer part number' });
  }
  if (on('delivery_cost') && i.deliveryProblem) out.push({ check: 'delivery_cost', message: `no delivery cost: ${i.deliveryProblem}` });
  if (on('category')) {
    if (!i.categoryMapped) out.push({ check: 'category', message: 'category not mapped to eBay' });
    else if (i.missingAspects.length) out.push({ check: 'category', message: `missing item specifics: ${i.missingAspects.join(', ')}` });
  }
  if (on('size') && i.size && !i.sizeMapped) out.push({ check: 'size', message: `size "${i.size}" not mapped to an eBay size` });
  if (on('title') && !i.title.trim()) out.push({ check: 'title', message: 'no title' });
  if (on('description') && !i.description.trim()) out.push({ check: 'description', message: 'no description' });
  if (on('price')) {
    if (i.price === null) out.push({ check: 'price', message: 'not offered on the eBay channel' });
    else if (!(i.price > 0)) out.push({ check: 'price', message: 'price is zero' });
  }
  if (on('margin') && i.minMarginPercent !== null && i.cost !== null && i.price !== null && i.price > 0) {
    const exVat = i.price / (1 + i.vatRatePercent / 100);
    const margin = ((exVat - i.cost) / exVat) * 100;
    if (margin < i.minMarginPercent) out.push({ check: 'margin', message: `margin ${margin.toFixed(1)}% is below the ${i.minMarginPercent}% floor` });
  }
  for (const p of i.channelProblems) out.push({ check: 'channel', message: p });
  return out;
}

export const formatReason = (r: NotReadyReason): string => `${r.check}: ${r.message}`;
