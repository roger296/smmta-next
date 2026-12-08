/**
 * The eBay gateway port and the wire types it uses.
 *
 * Shapes are copied from eBay's own OpenAPI documents in
 * `docs/ebay/reference/` (Inventory, Fulfillment, Account v1, Notification,
 * Taxonomy, Metadata) and from `eBay_Graph.graphqls` for the Cancellation API.
 * Only the fields this integration reads or writes are typed. Anything not
 * confirmed from those documents is marked `// UNVERIFIED`.
 *
 * Every call takes an `EbayCallContext`: which connected account to act as and
 * which site to address. Nothing here knows about products or orders.
 *
 * The gateway has a listing half and an order half (docs/ebay/SPEC.md §
 * Architecture). Only the listing half would change if the GraphQL Listing API
 * were adopted later.
 */

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

export interface EbayCallContext {
  /** `channel_accounts.id` of the seller account the call acts as. */
  accountId: string;
  /** eBay marketplace id of the site addressed (from the site profile). */
  marketplaceId: string;
  /** Content-Language of the site (from the site profile). */
  contentLanguage: string;
}

export type EbayApi =
  | 'inventory'
  | 'fulfillment'
  | 'account'
  | 'notification'
  | 'taxonomy'
  | 'metadata'
  | 'media'
  | 'cancellation'
  | 'identity';

// ---------------------------------------------------------------------------
// Common
// ---------------------------------------------------------------------------

export interface EbayAmount {
  currency: string;
  value: string;
}

export interface EbayErrorDetail {
  errorId?: number;
  domain?: string;
  category?: string;
  message?: string;
  longMessage?: string;
  parameters?: Array<{ name?: string; value?: string }>;
}

// ---------------------------------------------------------------------------
// Inventory API (sell/inventory/v1)
// ---------------------------------------------------------------------------

export interface EbayInventoryItem {
  availability?: { shipToLocationAvailability?: { quantity?: number } };
  /** e.g. NEW */
  condition?: string;
  packageWeightAndSize?: { weight?: { unit: 'KILOGRAM' | 'GRAM' | 'POUND' | 'OUNCE'; value: number } };
  product?: {
    title?: string;
    description?: string;
    brand?: string;
    mpn?: string;
    ean?: string[];
    imageUrls?: string[];
    /** Item specifics: name → values. */
    aspects?: Record<string, string[]>;
  };
}

export interface EbayInventoryItemWithSku extends EbayInventoryItem {
  sku: string;
  locale?: string;
  inventoryItemGroupKeys?: string[];
}

export interface EbayInventoryItemsPage {
  inventoryItems?: EbayInventoryItemWithSku[];
  total?: number;
  limit?: number;
  next?: string;
}

export interface EbayInventoryItemGroup {
  title?: string;
  description?: string;
  imageUrls?: string[];
  aspects?: Record<string, string[]>;
  variantSKUs?: string[];
  variesBy?: {
    aspectsImageVariesBy?: string[];
    specifications?: Array<{ name: string; values: string[] }>;
  };
}

export interface EbayListingPolicies {
  fulfillmentPolicyId?: string;
  paymentPolicyId?: string;
  returnPolicyId?: string;
}

/** createOffer / updateOffer body (EbayOfferDetailsWithKeys / WithId). */
export interface EbayOfferInput {
  sku: string;
  marketplaceId: string;
  /** FIXED_PRICE */
  format: string;
  availableQuantity?: number;
  categoryId?: string;
  listingDescription?: string;
  listingPolicies?: EbayListingPolicies;
  merchantLocationKey?: string;
  pricingSummary?: { price: EbayAmount };
}

export interface EbayOffer extends EbayOfferInput {
  offerId: string;
  /** PUBLISHED or UNPUBLISHED */
  status?: string;
  listing?: { listingId?: string; listingStatus?: string };
}

export interface EbayPriceQuantityRequest {
  sku: string;
  shipToLocationAvailability?: { quantity: number };
  offers?: Array<{ offerId: string; availableQuantity?: number; price?: EbayAmount }>;
}

export interface EbayPriceQuantityResponse {
  sku?: string;
  offerId?: string;
  statusCode?: number;
  errors?: EbayErrorDetail[];
  warnings?: EbayErrorDetail[];
}

export interface EbayInventoryLocation {
  name?: string;
  location: {
    address: {
      addressLine1?: string;
      city?: string;
      postalCode?: string;
      country: string;
    };
  };
  /** WAREHOUSE, STORE, FULFILLMENT_CENTER */
  locationTypes?: string[];
  merchantLocationStatus?: 'ENABLED' | 'DISABLED';
}

// ---------------------------------------------------------------------------
// Account API v1 (sell/account/v1)
// ---------------------------------------------------------------------------

export interface EbayFulfillmentPolicyInput {
  name: string;
  marketplaceId: string;
  description?: string;
  categoryTypes: Array<{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES' | 'MOTORS_VEHICLES'; default?: boolean }>;
  handlingTime: { unit: 'DAY'; value: number };
  shippingOptions: Array<{
    /** DOMESTIC or INTERNATIONAL */
    optionType: string;
    /** FLAT_RATE or CALCULATED */
    costType: string;
    shippingServices: Array<{
      shippingServiceCode: string;
      shippingCost: EbayAmount;
      additionalShippingCost?: EbayAmount;
      freeShipping?: boolean;
      sortOrder?: number;
    }>;
  }>;
  globalShipping?: boolean;
  localPickup?: boolean;
}

export interface EbayFulfillmentPolicy extends EbayFulfillmentPolicyInput {
  fulfillmentPolicyId: string;
}

export interface EbayPolicySummary {
  id: string;
  name: string;
  marketplaceId?: string;
}

// ---------------------------------------------------------------------------
// Taxonomy API (commerce/taxonomy/v1)
// ---------------------------------------------------------------------------

export interface EbayCategorySuggestion {
  categoryId: string;
  categoryName: string;
  /** Ancestor names, nearest last. */
  path: string[];
}

export interface EbayItemAspect {
  name: string;
  required: boolean;
  /** REQUIRED / RECOMMENDED / OPTIONAL, from aspectUsage + aspectRequired. */
  usage: string;
  /** SELECTION_ONLY or FREE_TEXT */
  mode: string;
  enabledForVariations: boolean;
  /** SINGLE or MULTI */
  cardinality: string;
  values: string[];
}

// ---------------------------------------------------------------------------
// Fulfillment API (sell/fulfillment/v1)
// ---------------------------------------------------------------------------

export interface EbayAddress {
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  county?: string;
  stateOrProvince?: string;
  postalCode?: string;
  countryCode?: string;
}

export interface EbayOrderLineItem {
  lineItemId: string;
  legacyItemId?: string;
  legacyVariationId?: string;
  sku?: string;
  title?: string;
  quantity: number;
  lineItemCost?: EbayAmount;
  discountedLineItemCost?: EbayAmount;
  total?: EbayAmount;
  deliveryCost?: { shippingCost?: EbayAmount; handlingCost?: EbayAmount; discountAmount?: EbayAmount };
  appliedPromotions?: Array<{ description?: string; discountAmount?: EbayAmount; promotionId?: string }>;
  taxes?: Array<{ amount?: EbayAmount; taxType?: string }>;
  ebayCollectAndRemitTaxes?: Array<{ amount?: EbayAmount; taxType?: string; collectionMethod?: string }>;
  lineItemFulfillmentStatus?: string;
  lineItemFulfillmentInstructions?: { shipByDate?: string; maxEstimatedDeliveryDate?: string };
  listingMarketplaceId?: string;
  purchaseMarketplaceId?: string;
  variationAspects?: Array<{ name?: string; value?: string }>;
}

export interface EbayCancelRequest {
  cancelRequestId?: string;
  cancelInitiator?: string;
  cancelReason?: string;
  cancelRequestState?: string;
  cancelRequestedDate?: string;
  cancelCompletedDate?: string;
}

export interface EbayOrder {
  orderId: string;
  creationDate?: string;
  lastModifiedDate?: string;
  /** PAID, PENDING, FAILED, FULLY_REFUNDED, PARTIALLY_REFUNDED */
  orderPaymentStatus?: string;
  /** NOT_STARTED, IN_PROGRESS, FULFILLED */
  orderFulfillmentStatus?: string;
  sellerId?: string;
  buyer?: {
    username?: string;
    taxAddress?: { countryCode?: string; postalCode?: string };
    buyerRegistrationAddress?: { email?: string; fullName?: string };
  };
  pricingSummary?: {
    priceSubtotal?: EbayAmount;
    deliveryCost?: EbayAmount;
    deliveryDiscount?: EbayAmount;
    priceDiscount?: EbayAmount;
    tax?: EbayAmount;
    total?: EbayAmount;
  };
  cancelStatus?: { cancelState?: string; cancelledDate?: string; cancelRequests?: EbayCancelRequest[] };
  ebayCollectAndRemitTax?: boolean;
  fulfillmentStartInstructions?: Array<{
    fulfillmentInstructionsType?: string;
    ebaySupportedFulfillment?: boolean;
    maxEstimatedDeliveryDate?: string;
    shippingStep?: {
      shippingCarrierCode?: string;
      shippingServiceCode?: string;
      shipTo?: {
        fullName?: string;
        companyName?: string;
        email?: string;
        primaryPhone?: { phoneNumber?: string };
        contactAddress?: EbayAddress;
      };
    };
    finalDestinationAddress?: EbayAddress;
  }>;
  lineItems: EbayOrderLineItem[];
  /** Present when the order ships through eBay International Shipping (eBay's UK hub). */
  program?: { ebayInternationalShipping?: { returnsManagedBy?: string } };
  salesRecordReference?: string;
}

export interface EbayOrdersPage {
  orders: EbayOrder[];
  total?: number;
  offset?: number;
  limit?: number;
  next?: string;
}

export interface EbayOrderSearch {
  /** ISO timestamp: orders modified at or after this moment. */
  modifiedSince?: string;
  limit?: number;
  offset?: number;
}

export interface EbayShippingFulfillmentInput {
  lineItems: Array<{ lineItemId: string; quantity: number }>;
  shippedDate?: string;
  shippingCarrierCode: string;
  trackingNumber: string;
}

export interface EbayShippingFulfillment extends EbayShippingFulfillmentInput {
  fulfillmentId: string;
}

// ---------------------------------------------------------------------------
// Cancellation API (GraphQL, sell_cancellation in eBay_Graph.graphqls)
// ---------------------------------------------------------------------------

export type EbayCancellationReason = 'BUYER_REQUESTED' | 'OUT_OF_STOCK' | 'SHIPPING_ADDRESS_ISSUES' | 'UNPAID_CONTRACT';

export interface EbayContractCancellation {
  cancellationId: string;
  /** REQUESTED, PENDING, DECLINED, COMPLETED */
  status: string;
  /** BUYER, SELLER, EBAY */
  requester?: string;
  requestedAt?: string;
  closedAt?: string | null;
  orderIds: string[];
}

/** A cancellation mutation's outcome: eBay replies with a union of success and business errors. */
export type EbayCancellationResult =
  | { ok: true; cancellation: EbayContractCancellation }
  | { ok: false; errorType: string; errorCode: string; message: string };

// ---------------------------------------------------------------------------
// Notification API (commerce/notification/v1)
// ---------------------------------------------------------------------------

export interface EbayPublicKey {
  /** ECDSA */
  algorithm: string;
  /** SHA1 */
  digest: string;
  /** PEM, with BEGIN/END PUBLIC KEY lines. */
  key: string;
}

export interface EbayDestination {
  destinationId: string;
  name?: string;
  status?: string;
  deliveryConfig?: { endpoint?: string };
}

export interface EbaySubscription {
  subscriptionId: string;
  topicId: string;
  destinationId?: string;
  status?: string;
}

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

/** Calls that create, change or end listings; the half that would be replaced by the GraphQL Listing API. */
export interface EbayListingPort {
  createOrReplaceInventoryItem(ctx: EbayCallContext, sku: string, item: EbayInventoryItem): Promise<void>;
  getInventoryItem(ctx: EbayCallContext, sku: string): Promise<EbayInventoryItemWithSku | null>;
  getInventoryItems(ctx: EbayCallContext, page: { limit: number; offset: number }): Promise<EbayInventoryItemsPage>;
  createOrReplaceInventoryItemGroup(ctx: EbayCallContext, key: string, group: EbayInventoryItemGroup): Promise<void>;
  getInventoryItemGroup(ctx: EbayCallContext, key: string): Promise<EbayInventoryItemGroup | null>;
  deleteInventoryItemGroup(ctx: EbayCallContext, key: string): Promise<void>;
  createOffer(ctx: EbayCallContext, offer: EbayOfferInput): Promise<{ offerId: string }>;
  updateOffer(ctx: EbayCallContext, offerId: string, offer: EbayOfferInput): Promise<void>;
  /** Offers for one SKU on this site; empty when none exist. */
  getOffers(ctx: EbayCallContext, sku: string): Promise<EbayOffer[]>;
  deleteOffer(ctx: EbayCallContext, offerId: string): Promise<void>;
  publishOffer(ctx: EbayCallContext, offerId: string): Promise<{ listingId: string }>;
  publishOfferByInventoryItemGroup(ctx: EbayCallContext, key: string): Promise<{ listingId: string }>;
  withdrawOffer(ctx: EbayCallContext, offerId: string): Promise<{ listingId?: string }>;
  withdrawOfferByInventoryItemGroup(ctx: EbayCallContext, key: string): Promise<void>;
  bulkUpdatePriceQuantity(ctx: EbayCallContext, requests: EbayPriceQuantityRequest[]): Promise<EbayPriceQuantityResponse[]>;
  createOrReplaceInventoryLocation(ctx: EbayCallContext, key: string, location: EbayInventoryLocation): Promise<void>;
  getInventoryLocation(ctx: EbayCallContext, key: string): Promise<EbayInventoryLocation | null>;

  createFulfillmentPolicy(ctx: EbayCallContext, policy: EbayFulfillmentPolicyInput): Promise<{ fulfillmentPolicyId: string }>;
  updateFulfillmentPolicy(ctx: EbayCallContext, id: string, policy: EbayFulfillmentPolicyInput): Promise<void>;
  getFulfillmentPolicies(ctx: EbayCallContext): Promise<EbayFulfillmentPolicy[]>;
  getPaymentPolicies(ctx: EbayCallContext): Promise<EbayPolicySummary[]>;
  getReturnPolicies(ctx: EbayCallContext): Promise<EbayPolicySummary[]>;

  getDefaultCategoryTreeId(ctx: EbayCallContext): Promise<string>;
  getCategorySuggestions(ctx: EbayCallContext, treeId: string, query: string): Promise<EbayCategorySuggestion[]>;
  getItemAspectsForCategory(ctx: EbayCallContext, treeId: string, categoryId: string): Promise<EbayItemAspect[]>;
  /** Metadata API: the shipping service codes valid on this site. */
  getShippingServices(ctx: EbayCallContext): Promise<Array<{ code: string; description: string; domestic: boolean }>>;
}

/** Calls about orders, cancellations and inbound notifications. */
export interface EbayOrderPort {
  getOrder(ctx: EbayCallContext, orderId: string): Promise<EbayOrder | null>;
  getOrders(ctx: EbayCallContext, search: EbayOrderSearch): Promise<EbayOrdersPage>;
  createShippingFulfillment(ctx: EbayCallContext, orderId: string, input: EbayShippingFulfillmentInput): Promise<{ fulfillmentId: string }>;
  getShippingFulfillments(ctx: EbayCallContext, orderId: string): Promise<EbayShippingFulfillment[]>;

  approveContractCancellation(ctx: EbayCallContext, cancellationId: string): Promise<EbayCancellationResult>;
  declineContractCancellation(ctx: EbayCallContext, cancellationId: string): Promise<EbayCancellationResult>;
  createOrderCancellation(ctx: EbayCallContext, orderId: string, reason: EbayCancellationReason): Promise<EbayCancellationResult>;
  /** Cancellations waiting for the seller (or matching the filter) on this account. */
  sellerContractCancellations(ctx: EbayCallContext, opts?: { awaitingSellerOnly?: boolean }): Promise<EbayContractCancellation[]>;

  getPublicKey(ctx: Pick<EbayCallContext, 'accountId'>, keyId: string): Promise<EbayPublicKey>;
  getDestinations(ctx: EbayCallContext): Promise<EbayDestination[]>;
  createDestination(ctx: EbayCallContext, input: { name: string; endpoint: string; verificationToken: string }): Promise<{ destinationId: string }>;
  getSubscriptions(ctx: EbayCallContext): Promise<EbaySubscription[]>;
  createSubscription(ctx: EbayCallContext, input: { topicId: string; destinationId: string }): Promise<{ subscriptionId: string }>;
}

export interface EbayGateway {
  listing: EbayListingPort;
  orders: EbayOrderPort;
}

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

export interface EbayTokenGrant {
  accessToken: string;
  /** Seconds. */
  expiresIn: number;
  refreshToken?: string;
  /** Seconds. */
  refreshTokenExpiresIn?: number;
}

/** The OAuth half: consent page, code exchange, refresh. Implemented by EbayAuthClient and the fake. */
export interface EbayAuthPort {
  consentUrl(state: string, scopes: readonly string[]): string;
  exchangeCode(code: string): Promise<EbayTokenGrant>;
  refresh(refreshToken: string, scopes: readonly string[]): Promise<EbayTokenGrant>;
  /** Application token (client credentials), for app-level calls such as getPublicKey. */
  applicationToken(): Promise<EbayTokenGrant>;
}

/** What the transports need to authorise a call; supplied by modules/ebay (the token store). */
export interface EbayTokenProvider {
  getAccessToken(accountId: string): Promise<string>;
  /** Called after a 401: drop the cached token and mint a new one. */
  forceRefresh(accountId: string): Promise<string>;
}

/** The OAuth scopes the seller grants (docs/ebay/SPEC.md § Authentication). */
export const EBAY_SCOPES: readonly string[] = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
  'https://api.ebay.com/oauth/api_scope/sell.account',
  'https://api.ebay.com/oauth/api_scope/commerce.notification.subscription',
  'https://api.ebay.com/oauth/api_scope/sell.cancellation',
];
