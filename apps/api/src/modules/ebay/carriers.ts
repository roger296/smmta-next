/**
 * Our courier names → eBay shipping carrier codes (docs/ebay/SPEC.md § Orders,
 * Tracking back to eBay). The channel setting `carrierMap` is edited on the
 * Connection screen; until a person edits it, it holds the defaults below, the
 * couriers found in the codebase (Smooth Parcel labels, own-label couriers,
 * supplier tracking).
 *
 * UNVERIFIED: eBay's carrier codes come from the Trading API's
 * ShippingCarrierCodeType / GeteBayDetails(ShippingCarrierDetails), which the
 * reference files here do not include. The defaults are the commonly used UK
 * values; check them against GeteBayDetails before go-live (docs/ebay/BLOCKERS.md).
 */

/** eBay's value for a carrier it does not list. */
export const OTHER_CARRIER = 'Other';

export const DEFAULT_CARRIER_MAP: Readonly<Record<string, string>> = {
  'Royal Mail': 'RoyalMail',
  Parcelforce: 'Parcelforce',
  DPD: 'DPD',
  'DPD UK': 'DPD',
  Evri: 'Hermes',
  Hermes: 'Hermes',
  DHL: 'DHL',
  UPS: 'UPS',
  Yodel: 'Yodel',
  FedEx: 'FedEx',
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export interface CarrierChoice {
  code: string;
  mapped: boolean;
}

/**
 * The eBay code for a courier name. An exact name (ignoring case, spaces and
 * punctuation) wins; otherwise the longest mapped name the courier starts
 * with ("Royal Mail Tracked 48" → Royal Mail).
 */
export function carrierCodeFor(courierName: string | null | undefined, map: Record<string, string> = DEFAULT_CARRIER_MAP): CarrierChoice {
  const name = norm(courierName ?? '');
  if (!name) return { code: OTHER_CARRIER, mapped: false };
  const entries = Object.entries(map)
    .map(([k, v]) => [norm(k), v.trim()] as const)
    .filter(([k, v]) => k && v);
  const exact = entries.find(([k]) => k === name);
  if (exact) return { code: exact[1], mapped: true };
  const prefix = entries.filter(([k]) => name.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0];
  if (prefix) return { code: prefix[1], mapped: true };
  return { code: OTHER_CARRIER, mapped: false };
}

/** eBay takes letters and digits only: no spaces or hyphens, even when the label shows them. */
export function cleanTrackingNumber(raw: string | null | undefined): string {
  return (raw ?? '').replace(/[^A-Za-z0-9]/g, '');
}
