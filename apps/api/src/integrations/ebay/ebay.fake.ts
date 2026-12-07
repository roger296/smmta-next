/**
 * In-memory eBay for tests and for a deployment with no keyset (like
 * FakeMollie). It holds inventory items, offers, item groups, listings,
 * policies, locations, orders, fulfilments, cancellations, destinations and
 * subscriptions, records every call, and can be scripted to fail, time out,
 * rate-limit, or apply a change and then time out (the case the sync log's
 * reconcile step exists for).
 *
 * It throws the same error classes as the real transports, and honours the
 * shared rate-limit pauses, so code under test cannot tell the difference.
 */
import { randomUUID } from 'node:crypto';
import type {
  EbayApi,
  EbayAuthPort,
  EbayCallContext,
  EbayCancellationReason,
  EbayCancellationResult,
  EbayCategorySuggestion,
  EbayContractCancellation,
  EbayDestination,
  EbayFulfillmentPolicy,
  EbayFulfillmentPolicyInput,
  EbayGateway,
  EbayInventoryItem,
  EbayInventoryItemGroup,
  EbayInventoryItemWithSku,
  EbayInventoryLocation,
  EbayItemAspect,
  EbayListingPort,
  EbayOffer,
  EbayOfferInput,
  EbayOrder,
  EbayOrderPort,
  EbayPolicySummary,
  EbayPriceQuantityRequest,
  EbayPriceQuantityResponse,
  EbayPublicKey,
  EbayShippingFulfillment,
  EbayShippingFulfillmentInput,
  EbaySubscription,
  EbayTokenGrant,
  EbayTokenProvider,
} from './ebay.types.js';
import { EbayAmbiguousError, EbayHttpError, EbayRateLimitError } from './errors.js';
import { EbayInvalidGrantError } from './ebay-auth.js';
import { apiPausedUntil, pauseApi } from './rate-limits.js';

export type FakeBehaviour =
  | { kind: 'error'; error: Error }
  | { kind: 'http'; status: number; errorId?: number; message?: string }
  | { kind: 'timeout' }
  | { kind: 'apply-then-timeout' }
  | { kind: 'rate-limit'; resetInMs?: number };

export interface FakeCall {
  op: string;
  args: unknown[];
  at: number;
}

interface FakeListing {
  listingId: string;
  /** A single offer's id, or the item group's key. */
  offerId?: string;
  groupKey?: string;
  status: 'ACTIVE' | 'ENDED';
}

const OP_API: Record<string, EbayApi> = {
  getOrder: 'fulfillment',
  getOrders: 'fulfillment',
  createShippingFulfillment: 'fulfillment',
  getShippingFulfillments: 'fulfillment',
  approveContractCancellation: 'cancellation',
  declineContractCancellation: 'cancellation',
  createOrderCancellation: 'cancellation',
  sellerContractCancellations: 'cancellation',
  getPublicKey: 'notification',
  getDestinations: 'notification',
  createDestination: 'notification',
  getSubscriptions: 'notification',
  createSubscription: 'notification',
  createFulfillmentPolicy: 'account',
  updateFulfillmentPolicy: 'account',
  getFulfillmentPolicies: 'account',
  getPaymentPolicies: 'account',
  getReturnPolicies: 'account',
  getDefaultCategoryTreeId: 'taxonomy',
  getCategorySuggestions: 'taxonomy',
  getItemAspectsForCategory: 'taxonomy',
  getShippingServices: 'metadata',
};

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

export class FakeEbay implements EbayGateway {
  readonly calls: FakeCall[] = [];
  private readonly scripts = new Map<string, FakeBehaviour[]>();

  readonly inventoryItems = new Map<string, EbayInventoryItemWithSku>();
  readonly groups = new Map<string, EbayInventoryItemGroup>();
  readonly offers = new Map<string, EbayOffer>();
  readonly listings = new Map<string, FakeListing>();
  readonly locations = new Map<string, EbayInventoryLocation>();
  readonly fulfillmentPolicies = new Map<string, EbayFulfillmentPolicy>();
  paymentPolicies: EbayPolicySummary[] = [{ id: 'pay-1', name: 'PayPal and cards' }];
  returnPolicies: EbayPolicySummary[] = [{ id: 'ret-1', name: '30-day returns' }];
  categorySuggestions: EbayCategorySuggestion[] = [];
  readonly aspects = new Map<string, EbayItemAspect[]>();
  shippingServices: Array<{ code: string; description: string; domestic: boolean }> = [
    { code: 'UK_OtherCourier', description: 'Other courier', domestic: true },
  ];
  /** eBay's orders, by order id. */
  readonly ebayOrders = new Map<string, EbayOrder>();
  readonly fulfillments = new Map<string, EbayShippingFulfillment[]>();
  readonly cancellations = new Map<string, EbayContractCancellation>();
  readonly destinations = new Map<string, EbayDestination & { verificationToken?: string }>();
  readonly subscriptions = new Map<string, EbaySubscription>();
  readonly publicKeys = new Map<string, EbayPublicKey>();

  readonly listing: EbayListingPort;
  readonly orders: EbayOrderPort;

  constructor(private readonly tokens?: EbayTokenProvider) {
    this.listing = this.buildListing();
    this.orders = this.buildOrders();
  }

  // ---- scripting -----------------------------------------------------------

  /** Make the next `times` calls to `op` behave as given (FIFO). */
  inject(op: string, behaviour: FakeBehaviour, times = 1): this {
    const q = this.scripts.get(op) ?? [];
    for (let i = 0; i < times; i++) q.push(behaviour);
    this.scripts.set(op, q);
    return this;
  }

  clearScripts(): void {
    this.scripts.clear();
  }

  callsTo(op: string): FakeCall[] {
    return this.calls.filter((c) => c.op === op);
  }

  /** Calls that changed something on eBay (anything not a read). */
  writeCalls(): FakeCall[] {
    return this.calls.filter((c) => !/^get|^sellerContractCancellations/.test(c.op));
  }

  resetCalls(): void {
    this.calls.length = 0;
  }

  // ---- test helpers ----------------------------------------------------------

  /** A buyer purchases `qty` of a SKU: its quantity falls and an order appears. */
  buy(sku: string, qty: number, opts: { orderId?: string; buyer?: string; price?: string; currency?: string } = {}): EbayOrder {
    const item = this.inventoryItems.get(sku);
    if (!item) throw new Error(`FakeEbay: no inventory item ${sku}`);
    const have = item.availability?.shipToLocationAvailability?.quantity ?? 0;
    if (have < qty) throw new Error(`FakeEbay: only ${have} of ${sku}`);
    item.availability = { shipToLocationAvailability: { quantity: have - qty } };
    const offer = [...this.offers.values()].find((o) => o.sku === sku);
    if (offer) offer.availableQuantity = have - qty;
    const orderId = opts.orderId ?? `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const currency = opts.currency ?? offer?.pricingSummary?.price.currency ?? 'XXX';
    const unit = opts.price ?? offer?.pricingSummary?.price.value ?? '0.00';
    const total = (Number(unit) * qty).toFixed(2);
    const order: EbayOrder = {
      orderId,
      creationDate: new Date().toISOString(),
      lastModifiedDate: new Date().toISOString(),
      orderPaymentStatus: 'PAID',
      orderFulfillmentStatus: 'NOT_STARTED',
      buyer: { username: opts.buyer ?? 'fake_buyer', buyerRegistrationAddress: { email: 'buyer@example.com', fullName: 'Test Buyer' } },
      pricingSummary: { priceSubtotal: { value: total, currency }, deliveryCost: { value: '0.00', currency }, total: { value: total, currency } },
      fulfillmentStartInstructions: [
        {
          shippingStep: {
            shipTo: {
              fullName: 'Test Buyer',
              email: 'buyer@example.com',
              primaryPhone: { phoneNumber: '07700900000' },
              contactAddress: { addressLine1: '1 Test Street', city: 'Testtown', postalCode: 'TE1 1ST', countryCode: 'GB' },
            },
          },
        },
      ],
      lineItems: [
        {
          lineItemId: `${orderId}-1`,
          sku,
          title: item.product?.title,
          quantity: qty,
          lineItemCost: { value: total, currency },
          total: { value: total, currency },
          lineItemFulfillmentInstructions: { shipByDate: new Date(Date.now() + 2 * 86400_000).toISOString() },
        },
      ],
    };
    this.ebayOrders.set(orderId, order);
    return order;
  }

  addOrder(order: EbayOrder): void {
    this.ebayOrders.set(order.orderId, clone(order));
  }

  /** A buyer (or eBay) asks to cancel an order: a REQUESTED cancellation, and the order's cancel state IN_PROGRESS. */
  requestCancellation(orderId: string, opts: { requester?: string } = {}): EbayContractCancellation {
    const c: EbayContractCancellation = { cancellationId: `cx-${randomUUID().slice(0, 8)}`, status: 'REQUESTED', requester: opts.requester ?? 'BUYER', requestedAt: new Date().toISOString(), closedAt: null, orderIds: [orderId] };
    this.cancellations.set(c.cancellationId, c);
    this.syncCancelStatus(c);
    return clone(c);
  }

  /** eBay closes a cancellation by itself (completed, or the buyer withdrew it). */
  closeCancellation(cancellationId: string, to: 'COMPLETED' | 'DECLINED'): void {
    const c = this.cancellations.get(cancellationId);
    if (!c) throw new Error(`FakeEbay: no cancellation ${cancellationId}`);
    c.status = to;
    c.closedAt = new Date().toISOString();
    this.syncCancelStatus(c);
  }

  /** The Fulfillment API's view of a cancellation on the order (cancelStatus). */
  private syncCancelStatus(c: EbayContractCancellation): void {
    for (const orderId of c.orderIds) {
      const o = this.ebayOrders.get(orderId);
      if (!o) continue;
      const requestState = c.status === 'COMPLETED' ? 'COMPLETED' : c.status === 'DECLINED' ? 'REJECTED' : 'REQUESTED';
      const others = (o.cancelStatus?.cancelRequests ?? []).filter((r) => r.cancelRequestId !== c.cancellationId);
      o.cancelStatus = {
        cancelState: c.status === 'COMPLETED' ? 'CANCELED' : c.status === 'DECLINED' ? 'NONE_REQUESTED' : 'IN_PROGRESS',
        ...(c.status === 'COMPLETED' ? { cancelledDate: c.closedAt ?? new Date().toISOString() } : {}),
        cancelRequests: [...others, { cancelRequestId: c.cancellationId, cancelInitiator: c.requester, cancelRequestState: requestState, cancelRequestedDate: c.requestedAt }],
      };
      o.lastModifiedDate = new Date().toISOString();
    }
  }

  quantityOf(sku: string): number | undefined {
    return this.inventoryItems.get(sku)?.availability?.shipToLocationAvailability?.quantity;
  }

  activeListings(): FakeListing[] {
    return [...this.listings.values()].filter((l) => l.status === 'ACTIVE');
  }

  // ---- internals -----------------------------------------------------------

  private async enter(op: string, ctx: Pick<EbayCallContext, 'accountId'> | undefined, args: unknown[]): Promise<FakeBehaviour | undefined> {
    const api = OP_API[op] ?? 'inventory';
    const paused = apiPausedUntil(api);
    if (paused) throw new EbayRateLimitError(api, paused);
    if (this.tokens && ctx?.accountId && op !== 'getPublicKey') await this.tokens.getAccessToken(ctx.accountId);
    this.calls.push({ op, args: clone(args), at: Date.now() });
    const q = this.scripts.get(op);
    const b = q?.shift();
    if (!b) return undefined;
    switch (b.kind) {
      case 'error':
        throw b.error;
      case 'http':
        throw new EbayHttpError(api, b.status, b.errorId ? [{ errorId: b.errorId, message: b.message }] : [], b.message);
      case 'timeout':
        throw new EbayAmbiguousError(api, 'timeout');
      case 'rate-limit': {
        const until = new Date(Date.now() + (b.resetInMs ?? 60_000));
        pauseApi(api, until);
        throw new EbayRateLimitError(api, until);
      }
      case 'apply-then-timeout':
        return b;
    }
  }

  private async run<T>(op: string, ctx: Pick<EbayCallContext, 'accountId'> | undefined, args: unknown[], fn: () => T): Promise<T> {
    const b = await this.enter(op, ctx, args);
    const out = fn();
    if (b?.kind === 'apply-then-timeout') throw new EbayAmbiguousError(OP_API[op] ?? 'inventory', 'timeout');
    return clone(out);
  }

  private notFound(api: EbayApi, what: string): never {
    throw new EbayHttpError(api, 404, [{ errorId: 404, message: `${what} not found` }]);
  }

  private buildListing(): EbayListingPort {
    return {
      createOrReplaceInventoryItem: (ctx, sku, item: EbayInventoryItem) =>
        this.run('createOrReplaceInventoryItem', ctx, [sku, item], () => {
          const prev = this.inventoryItems.get(sku);
          this.inventoryItems.set(sku, { ...clone(item), sku, locale: ctx.contentLanguage, inventoryItemGroupKeys: prev?.inventoryItemGroupKeys });
        }),
      getInventoryItem: (ctx, sku) => this.run('getInventoryItem', ctx, [sku], () => this.inventoryItems.get(sku) ?? null),
      getInventoryItems: (ctx, page) =>
        this.run('getInventoryItems', ctx, [page], () => {
          const all = [...this.inventoryItems.values()];
          return { inventoryItems: all.slice(page.offset, page.offset + page.limit), total: all.length, limit: page.limit };
        }),
      createOrReplaceInventoryItemGroup: (ctx, key, group) =>
        this.run('createOrReplaceInventoryItemGroup', ctx, [key, group], () => {
          this.groups.set(key, clone(group));
          for (const sku of group.variantSKUs ?? []) {
            const item = this.inventoryItems.get(sku);
            if (item) item.inventoryItemGroupKeys = [key];
          }
        }),
      getInventoryItemGroup: (ctx, key) => this.run('getInventoryItemGroup', ctx, [key], () => this.groups.get(key) ?? null),
      deleteInventoryItemGroup: (ctx, key) =>
        this.run('deleteInventoryItemGroup', ctx, [key], () => {
          this.groups.delete(key);
        }),
      createOffer: (ctx, offer: EbayOfferInput) =>
        this.run('createOffer', ctx, [offer], () => {
          const existing = [...this.offers.values()].find((o) => o.sku === offer.sku && o.marketplaceId === offer.marketplaceId);
          if (existing) {
            throw new EbayHttpError('inventory', 400, [{ errorId: 25002, message: 'Offer entity already exists' }]);
          }
          const offerId = `offer-${randomUUID().slice(0, 8)}`;
          this.offers.set(offerId, { ...clone(offer), offerId, status: 'UNPUBLISHED' });
          return { offerId };
        }),
      updateOffer: (ctx, offerId, offer) =>
        this.run('updateOffer', ctx, [offerId, offer], () => {
          const o = this.offers.get(offerId) ?? this.notFound('inventory', `offer ${offerId}`);
          this.offers.set(offerId, { ...o, ...clone(offer), offerId, status: o.status, listing: o.listing });
        }),
      getOffers: (ctx, sku) => this.run('getOffers', ctx, [sku], () => [...this.offers.values()].filter((o) => o.sku === sku && o.marketplaceId === ctx.marketplaceId)),
      deleteOffer: (ctx, offerId) =>
        this.run('deleteOffer', ctx, [offerId], () => {
          this.offers.delete(offerId);
        }),
      publishOffer: (ctx, offerId) =>
        this.run('publishOffer', ctx, [offerId], () => {
          const o = this.offers.get(offerId) ?? this.notFound('inventory', `offer ${offerId}`);
          if (!this.inventoryItems.has(o.sku)) throw new EbayHttpError('inventory', 400, [{ errorId: 25705, message: 'No inventory item for SKU' }]);
          const existing = o.listing?.listingId ? this.listings.get(o.listing.listingId) : undefined;
          const listingId = existing?.listingId ?? `${110000000000 + this.listings.size + 1}`;
          this.listings.set(listingId, { listingId, offerId, status: 'ACTIVE' });
          o.status = 'PUBLISHED';
          o.listing = { listingId, listingStatus: 'ACTIVE' };
          return { listingId };
        }),
      publishOfferByInventoryItemGroup: (ctx, key) =>
        this.run('publishOfferByInventoryItemGroup', ctx, [key], () => {
          const g = this.groups.get(key) ?? this.notFound('inventory', `item group ${key}`);
          const skus = g.variantSKUs ?? [];
          const offers = [...this.offers.values()].filter((o) => skus.includes(o.sku) && o.marketplaceId === ctx.marketplaceId);
          if (offers.length === 0) throw new EbayHttpError('inventory', 400, [{ errorId: 25016, message: 'No offers for the group' }]);
          const prior = [...this.listings.values()].find((l) => l.groupKey === key);
          const listingId = prior?.listingId ?? `${110000000000 + this.listings.size + 1}`;
          this.listings.set(listingId, { listingId, groupKey: key, status: 'ACTIVE' });
          for (const o of offers) {
            o.status = 'PUBLISHED';
            o.listing = { listingId, listingStatus: 'ACTIVE' };
          }
          return { listingId };
        }),
      withdrawOffer: (ctx, offerId) =>
        this.run('withdrawOffer', ctx, [offerId], () => {
          const o = this.offers.get(offerId) ?? this.notFound('inventory', `offer ${offerId}`);
          const listingId = o.listing?.listingId;
          if (listingId) {
            const l = this.listings.get(listingId);
            if (l) l.status = 'ENDED';
          }
          o.status = 'UNPUBLISHED';
          o.listing = listingId ? { listingId, listingStatus: 'ENDED' } : undefined;
          return { listingId };
        }),
      withdrawOfferByInventoryItemGroup: (ctx, key) =>
        this.run('withdrawOfferByInventoryItemGroup', ctx, [key], () => {
          for (const l of this.listings.values()) if (l.groupKey === key) l.status = 'ENDED';
          const g = this.groups.get(key);
          for (const o of this.offers.values()) {
            if (g?.variantSKUs?.includes(o.sku)) {
              o.status = 'UNPUBLISHED';
              if (o.listing) o.listing.listingStatus = 'ENDED';
            }
          }
        }),
      bulkUpdatePriceQuantity: (ctx, requests: EbayPriceQuantityRequest[]) =>
        this.run('bulkUpdatePriceQuantity', ctx, [requests], () => {
          if (requests.length > 25) throw new EbayHttpError('inventory', 400, [{ errorId: 25001, message: 'At most 25 requests per call' }]);
          return requests.map((r): EbayPriceQuantityResponse => {
            const item = this.inventoryItems.get(r.sku);
            if (!item) return { sku: r.sku, statusCode: 404, errors: [{ errorId: 25702, message: 'SKU not found' }] };
            if (r.shipToLocationAvailability) item.availability = { shipToLocationAvailability: { quantity: r.shipToLocationAvailability.quantity } };
            for (const o of r.offers ?? []) {
              const offer = this.offers.get(o.offerId);
              if (!offer) continue;
              if (o.availableQuantity !== undefined) {
                offer.availableQuantity = o.availableQuantity;
                item.availability = { shipToLocationAvailability: { quantity: o.availableQuantity } };
              }
              if (o.price) offer.pricingSummary = { price: clone(o.price) };
            }
            return { sku: r.sku, offerId: r.offers?.[0]?.offerId, statusCode: 200 };
          });
        }),
      createOrReplaceInventoryLocation: (ctx, key, location) =>
        this.run('createOrReplaceInventoryLocation', ctx, [key, location], () => {
          this.locations.set(key, clone(location));
        }),
      getInventoryLocation: (ctx, key) => this.run('getInventoryLocation', ctx, [key], () => this.locations.get(key) ?? null),

      createFulfillmentPolicy: (ctx, policy: EbayFulfillmentPolicyInput) =>
        this.run('createFulfillmentPolicy', ctx, [policy], () => {
          if ([...this.fulfillmentPolicies.values()].some((p) => p.name === policy.name && p.marketplaceId === policy.marketplaceId)) {
            throw new EbayHttpError('account', 400, [{ errorId: 20400, message: 'A policy with this name already exists' }]);
          }
          const id = `fp-${randomUUID().slice(0, 8)}`;
          this.fulfillmentPolicies.set(id, { ...clone(policy), fulfillmentPolicyId: id });
          return { fulfillmentPolicyId: id };
        }),
      updateFulfillmentPolicy: (ctx, id, policy) =>
        this.run('updateFulfillmentPolicy', ctx, [id, policy], () => {
          if (!this.fulfillmentPolicies.has(id)) this.notFound('account', `fulfilment policy ${id}`);
          this.fulfillmentPolicies.set(id, { ...clone(policy), fulfillmentPolicyId: id });
        }),
      getFulfillmentPolicies: (ctx) => this.run('getFulfillmentPolicies', ctx, [], () => [...this.fulfillmentPolicies.values()].filter((p) => p.marketplaceId === ctx.marketplaceId)),
      getPaymentPolicies: (ctx) => this.run('getPaymentPolicies', ctx, [], () => this.paymentPolicies),
      getReturnPolicies: (ctx) => this.run('getReturnPolicies', ctx, [], () => this.returnPolicies),
      getDefaultCategoryTreeId: (ctx) => this.run('getDefaultCategoryTreeId', ctx, [], () => `tree-${ctx.marketplaceId}`),
      getCategorySuggestions: (ctx, treeId, q) => this.run('getCategorySuggestions', ctx, [treeId, q], () => this.categorySuggestions),
      getItemAspectsForCategory: (ctx, treeId, categoryId) => this.run('getItemAspectsForCategory', ctx, [treeId, categoryId], () => this.aspects.get(categoryId) ?? []),
      getShippingServices: (ctx) => this.run('getShippingServices', ctx, [], () => this.shippingServices),
    };
  }

  private buildOrders(): EbayOrderPort {
    return {
      getOrder: (ctx, orderId) => this.run('getOrder', ctx, [orderId], () => this.ebayOrders.get(orderId) ?? null),
      getOrders: (ctx, search) =>
        this.run('getOrders', ctx, [search], () => {
          const since = search.modifiedSince ? Date.parse(search.modifiedSince) : 0;
          const all = [...this.ebayOrders.values()]
            .filter((o) => Date.parse(o.lastModifiedDate ?? o.creationDate ?? new Date(0).toISOString()) >= since)
            .sort((a, b) => (a.lastModifiedDate ?? '').localeCompare(b.lastModifiedDate ?? ''));
          const offset = search.offset ?? 0;
          const limit = search.limit ?? 50;
          return { orders: all.slice(offset, offset + limit), total: all.length, offset, limit };
        }),
      createShippingFulfillment: (ctx, orderId, input: EbayShippingFulfillmentInput) =>
        this.run('createShippingFulfillment', ctx, [orderId, input], () => {
          if (!this.ebayOrders.has(orderId)) this.notFound('fulfillment', `order ${orderId}`);
          const fulfillmentId = `ff-${randomUUID().slice(0, 8)}`;
          const list = this.fulfillments.get(orderId) ?? [];
          list.push({ ...clone(input), fulfillmentId });
          this.fulfillments.set(orderId, list);
          return { fulfillmentId };
        }),
      getShippingFulfillments: (ctx, orderId) => this.run('getShippingFulfillments', ctx, [orderId], () => this.fulfillments.get(orderId) ?? []),
      approveContractCancellation: (ctx, id) => this.run('approveContractCancellation', ctx, [id], () => this.cancelAction(id, 'COMPLETED')),
      declineContractCancellation: (ctx, id) => this.run('declineContractCancellation', ctx, [id], () => this.cancelAction(id, 'DECLINED')),
      createOrderCancellation: (ctx, orderId, reason: EbayCancellationReason) =>
        this.run('createOrderCancellation', ctx, [orderId, reason], (): EbayCancellationResult => {
          if (!this.ebayOrders.has(orderId)) return { ok: false, errorType: 'OrderNotFoundError', errorCode: 'ORDER_NOT_FOUND', message: 'Order not found' };
          const c: EbayContractCancellation = { cancellationId: `cx-${randomUUID().slice(0, 8)}`, status: 'COMPLETED', requester: 'SELLER', requestedAt: new Date().toISOString(), closedAt: new Date().toISOString(), orderIds: [orderId] };
          this.cancellations.set(c.cancellationId, c);
          this.syncCancelStatus(c);
          return { ok: true, cancellation: clone(c) };
        }),
      sellerContractCancellations: (ctx, opts) =>
        this.run('sellerContractCancellations', ctx, [opts], () =>
          [...this.cancellations.values()].filter((c) => opts?.awaitingSellerOnly === false || c.status === 'REQUESTED'),
        ),
      getPublicKey: (ctx, keyId) =>
        this.run('getPublicKey', ctx, [keyId], () => this.publicKeys.get(keyId) ?? this.notFound('notification', `public key ${keyId}`)),
      getDestinations: (ctx) => this.run('getDestinations', ctx, [], () => [...this.destinations.values()].map(({ verificationToken: _v, ...d }) => d)),
      createDestination: (ctx, input) =>
        this.run('createDestination', ctx, [{ ...input, verificationToken: '[redacted]' }], () => {
          const destinationId = `dest-${randomUUID().slice(0, 8)}`;
          this.destinations.set(destinationId, { destinationId, name: input.name, status: 'ENABLED', deliveryConfig: { endpoint: input.endpoint }, verificationToken: input.verificationToken });
          return { destinationId };
        }),
      getSubscriptions: (ctx) => this.run('getSubscriptions', ctx, [], () => [...this.subscriptions.values()]),
      createSubscription: (ctx, input) =>
        this.run('createSubscription', ctx, [input], () => {
          if ([...this.subscriptions.values()].some((s) => s.topicId === input.topicId)) {
            throw new EbayHttpError('notification', 409, [{ errorId: 195020, message: 'Subscription already exists' }]);
          }
          const subscriptionId = `sub-${randomUUID().slice(0, 8)}`;
          this.subscriptions.set(subscriptionId, { subscriptionId, topicId: input.topicId, destinationId: input.destinationId, status: 'ENABLED' });
          return { subscriptionId };
        }),
    };
  }

  private cancelAction(id: string, to: 'COMPLETED' | 'DECLINED'): EbayCancellationResult {
    const c = this.cancellations.get(id);
    if (!c) return { ok: false, errorType: 'ContractCancellationNotFoundError', errorCode: 'NOT_FOUND', message: 'Cancellation not found' };
    if (c.status !== 'REQUESTED') return { ok: false, errorType: 'ContractCancellationActionNotPermittedError', errorCode: 'NOT_PERMITTED', message: `Cancellation is ${c.status}` };
    c.status = to;
    c.closedAt = new Date().toISOString();
    this.syncCancelStatus(c);
    return { ok: true, cancellation: clone(c) };
  }
}

/**
 * A fake OAuth server. Codes and refresh tokens are made up; `revoke` makes a
 * refresh token fail as eBay does when the seller withdraws consent.
 */
export class FakeEbayAuth implements EbayAuthPort {
  refreshCalls = 0;
  exchangeCalls = 0;
  /** Seconds an access token lasts. */
  accessTtl = 7200;
  /** Seconds a refresh token lasts (about 18 months). */
  refreshTtl = 47_304_000;
  private readonly revoked = new Set<string>();
  private counter = 0;

  consentUrl(state: string, scopes: readonly string[]): string {
    const url = new URL('https://auth.sandbox.ebay.com/oauth2/authorize');
    url.searchParams.set('client_id', 'fake-client');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', scopes.join(' '));
    url.searchParams.set('state', state);
    return url.toString();
  }

  async exchangeCode(code: string): Promise<EbayTokenGrant> {
    this.exchangeCalls++;
    if (code === 'bad-code') throw new EbayInvalidGrantError('code not recognised');
    this.counter++;
    return { accessToken: `fake-access-${this.counter}`, expiresIn: this.accessTtl, refreshToken: `fake-refresh-${code}`, refreshTokenExpiresIn: this.refreshTtl };
  }

  async refresh(refreshToken: string): Promise<EbayTokenGrant> {
    this.refreshCalls++;
    if (this.revoked.has(refreshToken)) throw new EbayInvalidGrantError('refresh token revoked');
    this.counter++;
    return { accessToken: `fake-access-${this.counter}`, expiresIn: this.accessTtl };
  }

  async applicationToken(): Promise<EbayTokenGrant> {
    return { accessToken: 'fake-app-token', expiresIn: this.accessTtl };
  }

  revoke(refreshToken: string): void {
    this.revoked.add(refreshToken);
  }
}
