/**
 * The eBay site profile (docs/ebay/SPEC.md § Other eBay sites, "Built now").
 *
 * Each eBay site is its own channel, and everything that differs between
 * sites lives here: marketplace id, currency, language, home country, VAT
 * handling, the SKU suffix, the variation cap and the readiness checks. The
 * UK defaults below are the ONLY place in the integration where `EBAY_GB`,
 * `GBP`, `en-GB` or a VAT rate may be written; `no-site-literals.test.ts`
 * fails the build if one appears anywhere else.
 *
 * A channel names its site in `channels.config.siteProfile.marketplaceId`
 * and may override any field there; the defaults for that marketplace fill in
 * the rest.
 */

export type ReadinessCheck =
  | 'sku'
  | 'image'
  | 'identifiers'
  | 'delivery_cost'
  | 'category'
  | 'title'
  | 'description'
  | 'price'
  | 'margin'
  | 'size';

export const ALL_READINESS_CHECKS: readonly ReadinessCheck[] = [
  'sku',
  'image',
  'identifiers',
  'delivery_cost',
  'category',
  'title',
  'description',
  'price',
  'margin',
  'size',
];

export interface EbaySiteProfile {
  /** eBay's marketplace id, sent as X-EBAY-C-MARKETPLACE-ID and on every offer. */
  marketplaceId: string;
  /** ISO 4217 currency of every price and cost on this site. */
  currency: string;
  /** Content-Language of inventory items and offers; the item's locale. */
  contentLanguage: string;
  /** ISO 3166 country the site sells from; an order shipped elsewhere is noted. */
  homeCountry: string;
  /** IANA zone the site's calendar day (revision counter, reports) is read in. */
  timeZone: string;
  vat: {
    /** Standard VAT rate in percent applied to order lines on this site. */
    standardRatePercent: number;
    /** Whether listed prices include VAT (UK consumer prices do). */
    pricesIncludeVat: boolean;
    /** Our order VAT treatment for a standard-rated sale on this site. */
    standardTreatment: 'STANDARD_VAT_20' | 'REDUCED_VAT_5' | 'ZERO_RATED' | 'EXEMPT' | 'OUTSIDE_SCOPE' | 'REVERSE_CHARGE' | 'POSTPONED_VAT';
    /** Our order VAT treatment when eBay collected and remitted the tax itself. */
    collectedByMarketplaceTreatment: 'STANDARD_VAT_20' | 'REDUCED_VAT_5' | 'ZERO_RATED' | 'EXEMPT' | 'OUTSIDE_SCOPE' | 'REVERSE_CHARGE' | 'POSTPONED_VAT';
  };
  /** Appended to the stock code to make this site's eBay SKU. Empty for the first site. */
  skuSuffix: string;
  /** Most variations eBay accepts in one listing. A larger group is split by colour. */
  variationCap: number;
  /** Longest SKU eBay accepts, suffix included. */
  maxSkuLength: number;
  /** Longest listing title eBay accepts. */
  maxTitleLength: number;
  /** Where a buyer sees a listing: this address followed by the eBay item number. */
  viewItemUrlBase: string;
  /** eBay's domestic shipping service code used on postage policies. UNVERIFIED until the sandbox smoke test. */
  shippingServiceCode: string;
  /** The readiness checks applied before anything is sent to this site. */
  readinessChecks: ReadinessCheck[];
}

/** The defaults per marketplace. A new site is a new entry here plus a channel. */
export const SITE_PROFILE_DEFAULTS: Readonly<Record<string, EbaySiteProfile>> = {
  EBAY_GB: {
    marketplaceId: 'EBAY_GB',
    currency: 'GBP',
    contentLanguage: 'en-GB',
    homeCountry: 'GB',
    timeZone: 'Europe/London',
    vat: { standardRatePercent: 20, pricesIncludeVat: true, standardTreatment: 'STANDARD_VAT_20', collectedByMarketplaceTreatment: 'OUTSIDE_SCOPE' },
    skuSuffix: '',
    variationCap: 250,
    maxSkuLength: 50,
    maxTitleLength: 80,
    viewItemUrlBase: 'https://www.ebay.co.uk/itm/',
    // Not confirmed: eBay's OpenAPI documents name no service codes. The valid
    // list comes from the Metadata API's getShippingServices for the site, and
    // the code is editable per channel. See docs/ebay/BLOCKERS.md.
    shippingServiceCode: 'UK_OtherCourier',
    readinessChecks: [...ALL_READINESS_CHECKS],
  },
};

/** The marketplace a channel with no profile of its own is taken to be. */
export const DEFAULT_MARKETPLACE_ID = 'EBAY_GB';

export class UnknownEbaySiteError extends Error {
  constructor(marketplaceId: string) {
    super(`No eBay site profile for marketplace "${marketplaceId}"`);
    this.name = 'UnknownEbaySiteError';
  }
}

interface ChannelLike {
  config?: Record<string, unknown> | null;
}

/** The profile a channel's config describes: the marketplace's defaults with the channel's overrides on top. */
export function siteProfileFor(channel: ChannelLike): EbaySiteProfile {
  const raw = (channel.config?.siteProfile ?? {}) as Partial<EbaySiteProfile>;
  const marketplaceId = raw.marketplaceId ?? DEFAULT_MARKETPLACE_ID;
  const base = SITE_PROFILE_DEFAULTS[marketplaceId];
  if (!base) throw new UnknownEbaySiteError(marketplaceId);
  return {
    ...base,
    ...raw,
    marketplaceId,
    vat: { ...base.vat, ...(raw.vat ?? {}) },
    readinessChecks: raw.readinessChecks ?? [...base.readinessChecks],
  };
}

/** The eBay SKU for a stock code on this site. */
export function ebaySkuFor(stockCode: string, profile: EbaySiteProfile): string {
  return `${stockCode}${profile.skuSuffix}`;
}

/** The config a new channel for this marketplace starts with. */
export function initialSiteConfig(marketplaceId: string = DEFAULT_MARKETPLACE_ID): { siteProfile: { marketplaceId: string } } {
  if (!SITE_PROFILE_DEFAULTS[marketplaceId]) throw new UnknownEbaySiteError(marketplaceId);
  return { siteProfile: { marketplaceId } };
}
