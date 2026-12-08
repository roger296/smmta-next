/**
 * The real eBay gateway: the per-API classes behind the EbayGateway port.
 */
import type { EbayGateway, EbayListingPort, EbayOrderPort, EbayTokenProvider } from './ebay.types.js';
import { AccountApi } from './apis/account.js';
import { CancellationApi } from './apis/cancellation.js';
import { FulfillmentApi } from './apis/fulfillment.js';
import { InventoryApi } from './apis/inventory.js';
import { NotificationApi } from './apis/notification.js';
import { TaxonomyApi } from './apis/taxonomy.js';
import { GraphqlTransport } from './graphql-transport.js';
import { RestTransport, type EbayEnvironment } from './rest-transport.js';

export interface EbayClientOptions {
  env: EbayEnvironment;
  tokens: EbayTokenProvider;
  appToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

export class EbayClient implements EbayGateway {
  readonly listing: EbayListingPort;
  readonly orders: EbayOrderPort;

  constructor(opts: EbayClientOptions) {
    const rest = new RestTransport({ env: opts.env, tokens: opts.tokens, appToken: opts.appToken, fetchImpl: opts.fetchImpl });
    const gql = new GraphqlTransport({ env: opts.env, tokens: opts.tokens, fetchImpl: opts.fetchImpl });
    const inventory = new InventoryApi(rest);
    const account = new AccountApi(rest);
    const taxonomy = new TaxonomyApi(rest);
    const fulfillment = new FulfillmentApi(rest);
    const cancellation = new CancellationApi(gql);
    const notification = new NotificationApi(rest);
    const bind = <T extends object>(o: T) =>
      new Proxy(o, { get: (t, k) => { const v = (t as Record<string | symbol, unknown>)[k]; return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v; } });
    const inv = bind(inventory);
    const acc = bind(account);
    const tax = bind(taxonomy);
    this.listing = {
      createOrReplaceInventoryItem: inv.createOrReplaceInventoryItem,
      getInventoryItem: inv.getInventoryItem,
      getInventoryItems: inv.getInventoryItems,
      createOrReplaceInventoryItemGroup: inv.createOrReplaceInventoryItemGroup,
      getInventoryItemGroup: inv.getInventoryItemGroup,
      deleteInventoryItemGroup: inv.deleteInventoryItemGroup,
      createOffer: inv.createOffer,
      updateOffer: inv.updateOffer,
      getOffers: inv.getOffers,
      deleteOffer: inv.deleteOffer,
      publishOffer: inv.publishOffer,
      publishOfferByInventoryItemGroup: inv.publishOfferByInventoryItemGroup,
      withdrawOffer: inv.withdrawOffer,
      withdrawOfferByInventoryItemGroup: inv.withdrawOfferByInventoryItemGroup,
      bulkUpdatePriceQuantity: inv.bulkUpdatePriceQuantity,
      createOrReplaceInventoryLocation: inv.createOrReplaceInventoryLocation,
      getInventoryLocation: inv.getInventoryLocation,
      createFulfillmentPolicy: acc.createFulfillmentPolicy,
      updateFulfillmentPolicy: acc.updateFulfillmentPolicy,
      getFulfillmentPolicies: acc.getFulfillmentPolicies,
      getPaymentPolicies: acc.getPaymentPolicies,
      getReturnPolicies: acc.getReturnPolicies,
      getDefaultCategoryTreeId: tax.getDefaultCategoryTreeId,
      getCategorySuggestions: tax.getCategorySuggestions,
      getItemAspectsForCategory: tax.getItemAspectsForCategory,
      getShippingServices: tax.getShippingServices,
    };
    const ful = bind(fulfillment);
    const can = bind(cancellation);
    const not = bind(notification);
    this.orders = {
      getOrder: ful.getOrder,
      getOrders: ful.getOrders,
      createShippingFulfillment: ful.createShippingFulfillment,
      getShippingFulfillments: ful.getShippingFulfillments,
      approveContractCancellation: can.approveContractCancellation,
      declineContractCancellation: can.declineContractCancellation,
      createOrderCancellation: can.createOrderCancellation,
      sellerContractCancellations: can.sellerContractCancellations,
      getPublicKey: not.getPublicKey,
      getDestinations: not.getDestinations,
      createDestination: not.createDestination,
      getSubscriptions: not.getSubscriptions,
      createSubscription: not.createSubscription,
    };
  }
}
