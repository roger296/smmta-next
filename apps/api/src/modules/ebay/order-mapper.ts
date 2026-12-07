/**
 * eBay order → our order (docs/ebay/SPEC.md § Changes to the order mapping;
 * decisions B10, B14, B21, B22). Pure.
 *
 * Site, currency, tax eBay collected, delivery charge, dispatch-by date, buyer
 * username and phone are read from the order. Prices are VAT-inclusive, as
 * eBay charges them. Products come from the SKU map, never by stock code,
 * so this only extracts; the import resolves each SKU.
 */
import type { EbayAddress, EbayOrder } from '../../integrations/ebay/index.js';
import type { MarketplaceAddress } from '../../integrations/marketplace/marketplace.types.js';
import type { EbaySiteProfile } from './site-profile.js';

export class EbayOrderMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EbayOrderMappingError';
  }
}

export interface MappedEbayLine {
  lineItemId: string;
  sku: string | null;
  title: string | null;
  quantity: number;
  /** What the buyer paid for the line, after any eBay promotion, VAT included. */
  lineGross: number;
  unitGross: number;
}

export interface MappedEbayOrder {
  ebayOrderId: string;
  marketplaceId: string | null;
  currency: string;
  orderDate: string;
  lastModified: Date | null;
  paid: boolean;
  cancelState: string | null;
  buyerUsername: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  address: MarketplaceAddress;
  countryCode: string | null;
  shipBy: Date | null;
  deliveryCharge: number;
  /** What eBay charged the buyer in all, when it says. */
  total: number | null;
  taxCollectedByEbay: boolean;
  /** Shipped through eBay International Shipping (eBay's UK hub). */
  viaInternationalHub: boolean;
  /** Delivered outside the site's home country, or through the hub. */
  overseas: boolean;
  lines: MappedEbayLine[];
}

const money = (v: string | undefined | null): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

function addressOf(a: EbayAddress | undefined, name: string | undefined, phone: string | undefined): MarketplaceAddress {
  return {
    contactName: name,
    phone,
    line1: a?.addressLine1,
    line2: a?.addressLine2,
    city: a?.city,
    region: a?.stateOrProvince ?? a?.county,
    postCode: a?.postalCode,
    country: a?.countryCode,
  };
}

export function mapEbayOrder(o: EbayOrder, profile: Pick<EbaySiteProfile, 'homeCountry' | 'currency'>): MappedEbayOrder {
  if (!o.lineItems?.length) throw new EbayOrderMappingError('The order has no lines');
  const step = o.fulfillmentStartInstructions?.find((f) => f.shippingStep?.shipTo)?.shippingStep;
  const shipTo = step?.shipTo;
  const address = addressOf(shipTo?.contactAddress, shipTo?.fullName, shipTo?.primaryPhone?.phoneNumber);
  const countryCode = shipTo?.contactAddress?.countryCode ?? null;
  const currency = o.pricingSummary?.total?.currency ?? o.lineItems[0]?.lineItemCost?.currency ?? profile.currency;
  const lines: MappedEbayLine[] = o.lineItems.map((l) => {
    const quantity = Math.max(1, Math.floor(l.quantity ?? 1));
    const lineGross = money(l.discountedLineItemCost?.value ?? l.lineItemCost?.value);
    return { lineItemId: l.lineItemId, sku: l.sku?.trim() || null, title: l.title ?? null, quantity, lineGross, unitGross: Math.round((lineGross / quantity) * 100) / 100 };
  });
  const shipBys = o.lineItems.map((l) => l.lineItemFulfillmentInstructions?.shipByDate).filter((d): d is string => !!d).map((d) => new Date(d)).filter((d) => !Number.isNaN(d.getTime()));
  const viaHub = !!o.program?.ebayInternationalShipping;
  const created = o.creationDate ? new Date(o.creationDate) : new Date();
  return {
    ebayOrderId: o.orderId,
    marketplaceId: o.lineItems[0]?.listingMarketplaceId ?? o.lineItems[0]?.purchaseMarketplaceId ?? null,
    currency,
    orderDate: created.toISOString().slice(0, 10),
    lastModified: o.lastModifiedDate ? new Date(o.lastModifiedDate) : null,
    paid: o.orderPaymentStatus === 'PAID' || o.orderPaymentStatus === 'PARTIALLY_REFUNDED',
    cancelState: o.cancelStatus?.cancelState ?? null,
    buyerUsername: o.buyer?.username ?? null,
    name: shipTo?.fullName ?? o.buyer?.buyerRegistrationAddress?.fullName ?? o.buyer?.username ?? 'eBay buyer',
    email: shipTo?.email ?? o.buyer?.buyerRegistrationAddress?.email ?? null,
    phone: shipTo?.primaryPhone?.phoneNumber ?? null,
    address,
    countryCode,
    shipBy: shipBys.length ? new Date(Math.min(...shipBys.map((d) => d.getTime()))) : null,
    deliveryCharge: Math.max(0, Math.round((money(o.pricingSummary?.deliveryCost?.value) - money(o.pricingSummary?.deliveryDiscount?.value)) * 100) / 100),
    total: o.pricingSummary?.total?.value !== undefined ? money(o.pricingSummary.total.value) : null,
    taxCollectedByEbay: o.ebayCollectAndRemitTax === true,
    viaInternationalHub: viaHub,
    overseas: viaHub || (!!countryCode && countryCode !== profile.homeCountry),
    lines,
  };
}

/** The VAT rate for an eBay order line (decision B10): standard, or zero for a category on the channel's zero-rated list. */
export function vatRateFor(product: { categoryIds: string[] }, channel: { zeroRatedCategoryIds: string[]; standardRatePercent: number }): number {
  return product.categoryIds.some((c) => channel.zeroRatedCategoryIds.includes(c)) ? 0 : channel.standardRatePercent;
}
