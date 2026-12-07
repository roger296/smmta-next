# CleverDeals ↔ eBay Integration — Build Spec

Revised 7 December 2026. Owner: Roger.

> This is the repository copy of the specification. It is the document Claude Code reads.
> The build is executed from `docs/ebay/EBAY_BUILD_PROMPTS.md`, which resolves every open
> question below with a default. Where the two disagree on behaviour, the runbook wins.

## Summary

The integration turns the existing `ebay-uk` channel into a two-way connection: rule-driven listings out, stock and prices kept in step, orders and cancellations in, tracking back. It is built inside SMMTA-NEXT (`apps/api` plus the worker) on the shared product, stock and order model, so eBay and the CleverDeals shops sell from one stock figure.

Four decisions shape the build:

- **No legacy APIs.** Listings and stock use the Inventory API, orders the Fulfillment API, events the Notification API, and cancellations the GraphQL Cancellation API. The Trading API, Platform Notifications and the old Post-Order API are not used anywhere.
- **Inventory API now, GraphQL Listing API later.** eBay's newest listing interface is capped at 5,000 calls a day per operation against 2 million for the Inventory API, and the two cannot manage each other's listings. All eBay calls sit behind one gateway interface so the listing side can be swapped. Confirmed on 7 December 2026.
- **Orders arrive by webhook, with a 5-minute poll behind it.** eBay's `ORDER_CONFIRMATION` notification triggers the import within seconds; the poll catches anything a webhook misses.
- **Stock is pushed on change, reconciled hourly and verified nightly.** Only changed quantities are sent, because eBay allows 250 revisions per listing per day.

Everything ships switched off, with sandbox and dry-run modes, as supplier ordering and messaging did.

**What exists today.** `EbayConnector` (101 lines) pulls open orders on demand using an access token pasted into the admin. There is no OAuth connection, no listing, no stock push, no cancellation handling and no tracking upload. The order import it feeds does not allocate stock or route drop-ship lines.

**Decided on 7 December 2026.** Any product from any CleverDeals store, including stores added later, can be sent to eBay, and any can be held back. Selection is explicit: nothing is listed until a scope entry includes it. The Inventory API is the listing API. Delivery costs are entered on one admin page, by weight for warehouse stock and per order for each drop-ship supplier. Product images are cleared for use on eBay. The remaining questions are under *Open questions*; none blocks prompt 1.

**Built for more than one eBay site.** Only the UK site is switched on. Each eBay site is modelled as its own channel, with its own currency, language, categories, policies and SKUs, so Germany or the US can be added later as configuration and content. See *Other eBay sites*.

## Requirements

Each of the seven original requirements is restated so it can be tested. Wording in *italics* is a gap the original left open, filled with a proposed default.

| ID | Requirement | Passes when |
| --- | --- | --- |
| R1 | Any product from any store can be put in scope for eBay, and any can be kept out. A product in scope is listed automatically when it meets the listing rules, or when a person forces it. Default rules: drop-ship free stock over 10, or warehouse free stock over 2, and eBay price under £50. *Free stock is measured after buffers. A per-product mode of Auto, Always or Never overrides the rules.* | A product crossing a threshold is live on eBay within one evaluation cycle (1 hour). A product out of scope, or set to Never, is not listed whatever its stock. |
| R2 | Keep eBay quantity, price and availability in step with SMMTA-NEXT. *Decreases are pushed within 1 minute; everything is reconciled hourly; eBay is read back nightly to catch drift.* | After a shop sale takes the last warehouse unit, the eBay quantity is 0 within 1 minute. The nightly check reports zero unexplained differences. |
| R3 | Create every paid eBay order in order processing, allocate warehouse stock and raise supplier orders for drop-ship lines. *Webhook first, 5-minute poll second; an order that cannot be imported is queued for a person, never dropped.* | 95% of orders exist in SMMTA-NEXT within 60 seconds of checkout and 100% within 10 minutes. No eBay order is imported twice. |
| R4 | Reflect eBay cancellations in order processing. *A request on an order not yet picked or sent to a supplier is approved automatically; anything later is held for a person.* | A cancelled order is CANCELLED with stock released within 1 minute of eBay's notification, or within 10 minutes by poll. |
| R5 | Use current-generation eBay APIs only. | No call to the Trading API, Platform Notifications or the legacy Post-Order API anywhere in the code. |
| R6 | Publish a product group as one eBay listing with variations by colour and size, each variation carrying its own SKU, price and stock. | A group with size and colour axes appears as one listing; buying one variation reduces only that SKU. |
| R7 | Charge eBay buyers postage that matches the real cost of the parcel. *Costs are entered on one admin page: by weight for warehouse stock, per order for each drop-ship supplier. Each cost maps to one eBay postage policy.* | For every active listing, eBay's postage charge equals the cost entered on the Delivery costs page, to the penny. |
| R8 | *Send courier and tracking number back to eBay when an order is dispatched, including supplier-shipped parcels.* | Tracking is on the eBay order within 5 minutes of dispatch in SMMTA-NEXT. |
| R9 | *Fail safe: a person can stop all eBay activity with one switch, and every call is logged with its result.* | Setting the kill switch stops listing, stock pushes and cancellations inside 1 minute; order import continues. |

R8 and R9 are additions. Without tracking upload, eBay counts orders as late, which lowers the seller rating that listings depend on.

## Current system

Most of what the integration needs already exists in SMMTA-NEXT; the eBay work is mainly new outbound calls and a rules engine on top. Read from `main` at commit `29793ae` (2 December 2026).

| Area | What exists | How the integration uses it |
| --- | --- | --- |
| Channels | `channels` lists `ebay-uk` as a marketplace. `product_channels` holds an offered flag and a price override per product per channel. `ChannelService.getChannelPrice()` is the one source of a channel price. | The eBay price always comes from `getChannelPrice()`. `product_channels` gains the listing mode and quantity cap. |
| Variants | Each variant is its own `products` row, linked by `group_id`. `products.attributes` holds `{ size, colour }`; `product_groups.attribute_axes` names the axes. | A group maps to one eBay inventory item group; each product row to one SKU within it. |
| Stock | `getVariantAvailabilityBatch()` returns warehouse free stock and supplier free stock per product, already net of each supplier's `stock_buffer`. | The single input to listing rules and to the quantity sent to eBay. |
| Drop-ship | `supplier_products` caches each supplier's stock and cost. Supplier polls run in their own worker lanes; a full Ralawise sweep takes about 7 hours. | Rules can require a recent snapshot before a drop-ship item is listed. |
| Order import | `MarketplaceService.importOrders()` takes a normalised `MarketplaceOrder`, skips duplicates by `third_party_order_id`, matches lines by stock code then EAN, and creates the order. | Kept as the single way in. Extended to allocate stock, route drop-ship lines and record eBay line IDs. |
| eBay connector | `ebay.connector.ts` calls the Fulfillment API `getOrders` with a pasted token and assumes 20% VAT on every line. | Replaced by a full client with OAuth, token refresh and tax taken from the product. |
| Events and jobs | pg-boss worker with a cron registry (`worker/registry.ts`) and domain events (`order.created`, `order.paid`, `order.allocated`, `order.dispatched`, `stock.replenished`). | New jobs and handlers are added to the same registry. |
| Shipping | Smooth Parcel buys labels; `ShipOrderService` emits `order.dispatched` with courier and tracking. Delivery is charged per parcel: a supplier's `delivery_charge_gbp` or the shop's standard rate. | `order.dispatched` triggers the tracking upload. The per-parcel rule is the basis for eBay delivery costs. |
| Integration pattern | Luca: a client in `integrations/luca/`, with every call recorded in `gl_posting_log` for idempotency and retry. Secrets encrypted with `shared/crypto/encrypt.ts`. | Mirrored: `integrations/ebay/` plus an `ebay_sync_log` table. |
| Admin | Integrations → Marketplace import page; every admin route is reachable through the Claude connector. | Replaced by an eBay section. Connector access comes for free. |

Three gaps in the current import path matter for eBay:

- **No stock allocation on import.** `importOrders()` creates the order and emits `order.created` only. Supplier orders are raised on `order.paid`, which only the storefront checkout and pre-orders emit.
- **Order emails.** `order.created` triggers the order-placed email. eBay orders must be excluded: eBay sends its own confirmation, and buyer addresses are eBay aliases.
- **Errors are returned, not stored.** An unknown SKU fails the order in the response body. An unattended import needs these in a queue a person can see.

## eBay platform

Every job in the integration has a current eBay API, and the default call limits are far above what CleverDeals needs, with one exception: the new GraphQL Listing API. Marketplace is `EBAY_GB` throughout. Limits are from eBay's [API call limits](https://developer.ebay.com/develop/api/sell/api_call_limits) page.

| Job | API | Main operations | Default calls per day |
| --- | --- | --- | --- |
| Listings and variations | [Inventory API](https://developer.ebay.com/develop/guides/sell/listing-creation) (REST) | `createOrReplaceInventoryItem`, `createOffer`, `createOrReplaceInventoryItemGroup`, `publishOffer`, `publishOfferByInventoryItemGroup`, `withdrawOffer` | 2,000,000 |
| Stock and price | Inventory API | [`bulkUpdatePriceQuantity`](https://developer.ebay.com/api-docs/sell/inventory/resources/inventory_item/methods/bulkUpdatePriceQuantity) | shared with above |
| Orders | Fulfillment API (REST) | `getOrder`, `getOrders` | 100,000 |
| Tracking | Fulfillment API | `createShippingFulfillment` | shared with above |
| Events | [Notification API](https://developer.ebay.com/api-docs/commerce/notification/overview.html) | `createDestination`, `createSubscription`, `getPublicKey` | 10,000 |
| Cancellations | Cancellation API (GraphQL) | `approveContractCancellation`, `declineContractCancellation`, `createOrderCancellation`, `sellerContractCancellations` | 5,000; 300 for create and decline |
| Postage policies and rate tables | Account API v1 and v2 | `createFulfillmentPolicy`, `getRateTables`, `updateShippingCost` | 25,000 |
| Categories and item specifics | Taxonomy API, Metadata API | `getCategorySuggestions`, `getItemAspectsForCategory`, `getItemConditionPolicies` | 5,000 each |
| Images | Media API | `createImageFromUrl` | 200,000 |
| Limit monitoring | App Insights API (GraphQL) | `applicationApiRateLimits`, `userApiRateLimits` | 5,000 |

### The listing API choice

eBay now has two supported ways to create listings, and they do not mix. The [modern APIs migration guide](https://developer.ebay.com/develop/guides/sell/modern-apis-migration-guide) names the GraphQL Listing API (`createListing`, `updateListing`, `bulkUpdateInventory`) as the successor to the Trading API. The Inventory API remains fully supported and has no retirement date published.

|  | Inventory API | GraphQL Listing API |
| --- | --- | --- |
| Age | 2017, REST | 2026, GraphQL |
| Default limit | 2,000,000 calls a day | 5,000 a day per operation |
| Stock update | `bulkUpdatePriceQuantity` | `bulkUpdateInventory`, up to four items a call |
| Model | SKU records, offers and groups, close to SMMTA-NEXT's own | One listing document per call |
| Cross-management | Listings cannot be revised by the other API | Listings cannot be revised by the other API |

Decision, 7 December 2026: build on the Inventory API. At four items a call and 5,000 calls a day, the Listing API can carry about 20,000 stock updates daily, which a clothing catalogue of 100,000 SKUs would exhaust. A higher limit needs eBay's Application Growth Check. The gateway interface keeps a later move possible, though existing listings would have to be recreated.

### Notifications

eBay posts events to one HTTPS endpoint. Setup is a one-off challenge: eBay sends a `challenge_code` and expects the SHA-256 hash of the code, a verification token and the endpoint URL. Each event then carries an `X-EBAY-SIGNATURE` header, verified against a public key that should be cached for about an hour. [Topics](https://developer.ebay.com/develop/api/sell/notification_events) used:

- `ORDER_CONFIRMATION`: buyer has checked out and paid. The payload has order and line IDs but no prices, so the handler calls `getOrder`.
- `ORDER_CANCELLATION_ACTIVITY`: cancellation requested, declined or completed.
- `ORDER_RETURN_ACTIVITY` and `ORDER_INQUIRY_ACTIVITY`: returns and item-not-received cases (phase 2).
- `AUTHORIZATION_REVOCATION` and `MARKETPLACE_ACCOUNT_DELETION`: application-level. A production keyset is expected to handle account-deletion notices before it is enabled.

### Authentication

The seller grants access once through eBay's consent page (OAuth authorisation code grant). SMMTA-NEXT stores the refresh token encrypted and mints short-lived access tokens from it. Access tokens last about 2 hours and refresh tokens about 18 months, so the connection page shows the expiry and warns 30 days ahead. Scopes needed: `sell.inventory`, `sell.fulfillment`, `sell.account`, `commerce.notification.subscription`, plus those listed for each Cancellation API operation.

### Set up on the eBay side

- [ ] Sandbox and production keysets created at developer.ebay.com, with the redirect URL (RuName) pointing at the admin's callback
- [ ] Account-deletion notification endpoint registered against the production keyset
- [ ] Seller account is a business account, opted in to business policies
- [ ] Out-of-stock control switched on, so a listing at zero stock stays alive and keeps its sales history
- [ ] Payment and returns policies created; postage policies are created by the integration
- [ ] Selling limits checked: a new seller account has monthly caps on listings and value
- [ ] Sandbox seller and buyer test users created

### Recent eBay changes that affect the build

- Trading API `GetOrders` is reported as deprecated on 6 November 2026 and due to stop on 30 June 2027. eBay's API Deprecation Status page did not load during research, so confirm the dates there. The build does not use the call.
- Apparel and footwear listings with non-standard size values are now blocked, with Inventory API error 25129 ([Q3 2026 newsletter](https://developer.ebay.com/updates/newsletter/q3_2026)). Clothing sizes must be mapped to eBay's standard values.
- The Cancellation API's limits carry a note that they may change before general availability. The order poll therefore also reads each order's cancel status as a second route.

## Architecture

The integration is a new module inside the existing API and worker, not a separate service. It reads the catalogue and stock, and writes orders, through the same services the shops use.

| Flow | SMMTA-NEXT (existing) | eBay integration (new) | eBay |
| --- | --- | --- | --- |
| Listings, outward | Products, groups, stock: variants, images, free stock | Listing engine: scope, rules, checks, manual control | Inventory API: listings and variations |
| Stock and price, outward | Stock and price changes: sales, receipts, supplier poll | Stock and price sync: on change, hourly, nightly | Inventory API: price and quantity updates |
| Orders, inward | Order processing: allocation, supplier orders | Order import: webhook first, 5-minute poll | Notifications and orders: order webhook, then getOrder |
| Cancellations, inward | Order cancellation: release stock, stop supplier | Cancellation handler: approve, hold or alert | Cancellation events: webhook and Cancellation API |
| Tracking, outward | Dispatch: courier and tracking number | Tracking push: one call per parcel | Fulfillment API: shipping fulfilment record |

Three flows run outwards (listings, stock and price, tracking) and two run inwards (orders, cancellations). The middle column is everything this spec builds.

### Where the code lives

- `apps/api/src/integrations/ebay/`: the eBay client. OAuth and token refresh, a REST transport, a GraphQL transport, one file per eBay API, typed replies, and a fake for tests. Nothing here knows about products or orders.
- `apps/api/src/modules/ebay/`: the business logic. Listing engine, rules, quantity formula, order mapper, cancellation decisions, delivery costs, and the admin routes.
- `apps/api/src/worker/`: new entries in `registry.ts` for the jobs below.
- `apps/web/src/features/ebay/` and `routes/_authed/integrations/ebay/`: the admin screens.
- `integrations/marketplace/ebay.connector.ts` is removed. `MarketplaceService` stays as the single order entry point.

All eBay calls go through one `EbayGateway` interface with a listing half and an order half. The listing half is the only part that would change if the GraphQL Listing API is adopted later.

### Jobs

| Job | Runs | Does |
| --- | --- | --- |
| `ebay-listing-evaluate` | Hourly, at 5 past | Applies rules and checks; queues publish and end calls |
| `ebay-listing-publish` | When queued | Creates or updates one listing on eBay |
| `ebay-stock-push` | On a stock-lowering event | Sends one SKU's quantity |
| `ebay-stock-sync` | Hourly, at 25 past | Sends every changed quantity and price |
| `ebay-drift-check` | Nightly, 03:30 UK | Reads eBay back and reports differences |
| `ebay-order-import` | On webhook or poll | Imports one order |
| `ebay-order-poll` | Every 5 minutes | Finds new and changed orders |
| `ebay-cancellation` | On webhook or poll | Applies the cancellation decision table |
| `ebay-fulfilment-push` | On `order.dispatched` | Uploads courier and tracking |
| `ebay-token-check` | Daily | Warns before the refresh token expires |

The evaluate job runs at 5 past so it never overlaps the existing `stock-watch` on the hour or the Google stock feed at quarter past.

## Listing engine

An hourly job, `ebay-listing-evaluate`, decides for every product in scope whether it should be listed, and queues the eBay calls to make it so. Scope and rules are data, edited in the admin; no deploy is needed to change either. Each run looks only at products whose stock, price, scope or content changed since the last one, with a full pass nightly, so a catalogue of 100,000 SKUs stays cheap to evaluate.

### Listing scope

Nothing is sent to eBay until a scope entry includes it. Scope says what may go to eBay; the listing rules say when. A scope entry includes or excludes one of seven levels:

| Level | Example entry |
| --- | --- |
| Everything | Include all products in every store |
| Store | Include everything offered on Filament Store |
| Supplier | Exclude everything supplied by one supplier |
| Category | Include Hoodies and its sub-categories |
| Brand | Exclude one brand |
| Product group | Include one range with all its variants |
| Product | Exclude one SKU |

- **The most specific entry wins**, in the order product, group, brand, category, supplier, store, everything. At the same level an exclusion beats an inclusion.
- **A store is any storefront channel.** A product belongs to a store when `product_channels` offers it there. A store added later is a new channel and can be scoped the day it exists, with no code change.
- **Scope is opt-in.** Elsewhere a product with no `product_channels` rows counts as offered on every channel. That default does not apply to eBay listing; without this the first run would try to list the whole catalogue.
- A product sold in two stores is one SKU and gets one eBay listing.
- Scope is held per eBay channel, so a second eBay site has its own.

This allows, for example, all of one store except two brands, only three clothing categories, or nothing but twenty hand-picked products.

### Listing rules

A product in scope is listed when it passes any one active rule and every readiness check. The two default rules reproduce the original criteria:

| Rule | Source | Free stock | eBay price | Extra condition |
| --- | --- | --- | --- | --- |
| Warehouse | Own warehouse | over 2 | under £50 | none |
| Drop-ship | Supplier | over 10 | under £50 | supplier stock snapshot under 12 hours old |

- **Free stock** is the figure from `getVariantAvailabilityBatch()`: warehouse units not reserved or allocated, or supplier stock net of the supplier's buffer.
- **eBay price** is `getChannelPrice()` for `ebay-uk`, VAT included.
- A rule can also be narrowed by store, supplier, brand, category or minimum price, so further rules can be added without code.
- **Hysteresis.** A listing made at "over 10" is not withdrawn at 10. It stays live and its quantity follows stock down to zero. This stops listings flapping at the threshold.

### Manual control

Each product and each group has a listing mode on the eBay channel:

- **Auto** (default): the rules decide.
- **Always**: listed whenever it has stock and passes the readiness checks, whatever the rules say.
- **Never**: not listed; an existing listing is ended.

"List now" and "End listing" buttons act immediately instead of waiting for the hourly run.

### Readiness checks

A product that passes the rules but fails a check is not sent to eBay. It appears in the admin under "Not ready", with the reason:

- Stock code present, unique and short enough to become the eBay SKU (50 characters, including any site suffix)
- At least one image at a public HTTPS address
- Brand, plus EAN or manufacturer part number
- A delivery cost: a weight that falls in a warehouse weight band, or a supplier with a cost per order
- Our category mapped to an eBay category, with every required item specific filled
- Title of 80 characters or fewer and a description
- Price above zero and above the margin floor, where a cost is known

### Listing life cycle

1. **Not eligible**: fails the rules or is set to Never.
2. **Not ready**: passes the rules, fails a check.
3. **Queued**: calls to eBay are pending.
4. **Active**: live on eBay with quantity above zero.
5. **Out of stock**: live with quantity zero. The listing keeps its eBay item number, watchers and sales history, and returns when stock does.
6. **Ended**: withdrawn, because the product was unpublished, set to Never, or out of stock for 30 days.
7. **Error**: eBay rejected a call. The message is stored and a person is alerted after three failures.

### Single-product listings

A product with no group, or the only eligible member of its group, is listed alone: one inventory item, one offer, `publishOffer`.

### Variation listings

A product group becomes one eBay listing through an inventory item group. The steps, per eBay's listing guide, are one inventory item per SKU, one offer per SKU, the group record, then `publishOfferByInventoryItemGroup`.

| SMMTA-NEXT | eBay |
| --- | --- |
| `product_groups` row | Inventory item group; key is the group's ID |
| `products` row in the group | Inventory item and offer; SKU is `stock_code` |
| `attribute_axes`, such as `['size', 'colour']` | `variesBy.specifications`: Size, Colour |
| `attributes.colour` and that product's image | `aspectsImageVariesBy`: Colour, one picture set per colour |
| Group name, long description, gallery | Listing title, description and main images |
| Brand, material, department and similar | Item specifics shared by the whole group |
| Each product's channel price and free stock | Each variation's price and quantity |

Rules for groups:

- A group is listed when at least one variant passes the rules. Variants that are below threshold are included at quantity zero, so the size and colour grid is complete and each returns by itself when stock arrives.
- A variant failing a readiness check, or priced outside the rule, is left out of the group.
- **Sizes are normalised.** Supplier sizes are mapped to eBay's standard values for the category through the Taxonomy API, starting from the ordering already in `sizes.ts`. An unmapped size holds the variant back as Not ready.
- **Large ranges are split.** eBay caps the variations in one listing; 250 is the figure to confirm for each category through the Metadata API. A range above the cap is split by colour into several listings.
- **One postage policy per listing.** All variations share the listing's policies. A group whose variants come from both warehouse and supplier uses the delivery cost and dispatch time of its slower, dearer source.
- A SKU belongs to one listing only. Moving a product between groups ends its old variation before creating the new one.

## Stock and price sync

eBay quantity is kept right by three layers: an immediate push when stock falls, an hourly reconcile of everything, and a nightly read-back from eBay. Hourly alone would leave up to 59 minutes in which the last unit can sell twice.

### The quantity sent to eBay

```
eBay quantity = min(quantity cap, max(0, free stock - channel buffer))
```

- **Free stock**: warehouse free stock if above zero, otherwise supplier free stock. The two are not added together, so a listing's dispatch promise stays true to one source.
- **Channel buffer**: units held back from eBay. Default 0 for warehouse stock and 2 for drop-ship, on top of the supplier's own buffer.
- **Quantity cap**: the most eBay is ever shown. Default 10. A supplier holding 400 units moving to 380 then changes nothing on eBay, which removes most update traffic.

### Three layers

| Layer | Trigger | What it does |
| --- | --- | --- |
| Immediate | Any event that lowers a listed SKU's free stock: an order allocated, a checkout reservation, a stock adjustment, a supplier poll result | Queues `ebay-stock-push` for that SKU. Target: on eBay within 1 minute. |
| Hourly reconcile | Cron at 25 past the hour, job `ebay-stock-sync` | Works out the eBay quantity and price for every active SKU, compares each with the last value pushed, and sends only the differences. Increases travel here. |
| Nightly check | Cron at 03:30, job `ebay-drift-check` | Reads quantities and prices back from eBay, compares with SMMTA-NEXT, corrects differences and reports them in the morning digest. |

Price changes follow the same path. A change to a channel price override or base price is picked up by the hourly reconcile, or pushed at once with "Sync now".

### Staying inside eBay's revision limit

eBay allows a listing to be revised 250 times in a calendar day, and the design assumes each variation update counts against its listing. Four measures keep a 60-variation listing well below that:

- Only changed values are sent; the last pushed quantity and price are stored per SKU.
- The quantity cap absorbs most supplier stock movement.
- Each listing's revisions are counted per day. Above 200, increases wait for tomorrow and only decreases are sent.
- A burst of changes to one listing within 60 seconds is merged into one pass.

### Oversell protection

- An eBay order allocates warehouse stock on import, which lowers shop availability at once because both channels read the same stock.
- A shop sale triggers the immediate push to eBay.
- If an order arrives for stock that has gone, the line follows the existing rule: warehouse first, then a supplier that can cover it. If neither can, the order is held and a person is alerted before eBay's dispatch deadline.

## Orders

A paid eBay order reaches order processing within seconds by webhook, and within 5 minutes by poll if the webhook is missed. Polling costs 288 calls a day against a limit of 100,000, so there is no reason to wait 15 minutes.

### Import flow

1. eBay posts `ORDER_CONFIRMATION` to `POST /api/webhooks/ebay`. The route verifies the signature, stores the event in `ebay_notifications`, replies 200 and queues `ebay-order-import` with the order ID. No work is done inside the request.
2. The job calls `getOrder`, converts the result to a `MarketplaceOrder` and passes it to `MarketplaceService.importOrders()`. The eBay order ID is the duplicate key, so the webhook and the poll can both deliver the same order safely.
3. Each line's source is decided with the existing `decideLineFulfilment()`: warehouse when it holds the full quantity, otherwise a supplier.
4. Warehouse lines are allocated at once. The order then emits `order.paid` with source `ebay`, which raises supplier orders for drop-ship lines through the existing handler.
5. Pick note and label follow the existing rules. The order-placed email is suppressed for eBay orders.
6. `ebay_order_links` records the eBay order ID, each line's eBay line item ID, the buyer's username and the dispatch-by date.

The poll, `ebay-order-poll`, runs every 5 minutes. It asks for orders modified since the last successful run, less a 30-minute overlap, and feeds each into the same job. Because it filters on modification time, it also picks up cancellations and address changes.

### Changes to the order mapping

| Field | Now | Change |
| --- | --- | --- |
| VAT rate | 20% on every line | Taken from the product, so zero-rated lines such as children's clothing are right |
| Line identity | SKU, falling back to eBay item number | eBay SKU, resolved to the product through the SKU map; the eBay line item ID is stored for tracking upload |
| Customer | Matched by email, else a new customer per order | Matched by eBay username first, since eBay often supplies an alias email |
| Phone | Dropped | Kept on the delivery address for the courier |
| Dispatch-by date | Dropped | Stored and shown; drives the late-dispatch alert |
| Marketing consent | Not set | Always none; eBay buyers are never added to marketing lists |

### When an order cannot be imported

An unknown SKU, a missing address or an eBay error puts the order in an **eBay order errors** list with the reason and a Retry button, and sends an alert. The job retries by itself three times first. Nothing is discarded.

### Tracking back to eBay

On `order.dispatched`, job `ebay-fulfilment-push` calls `createShippingFulfillment` with the courier, tracking number and the eBay line item IDs in that parcel.

- An order split across warehouse and supplier produces one call per parcel.
- Supplier-shipped parcels use the courier and tracking the supplier returns, through the existing `shipDropShipOrder` path.
- Courier names are translated to eBay's carrier codes through a small mapping table. An unmapped courier is sent as "Other" with the name, and flagged.
- A daily check alerts on any eBay order within 24 hours of its dispatch-by date and not yet shipped.

## Cancellations, returns and refunds

A cancellation on eBay cancels the order in SMMTA-NEXT and releases its stock within a minute, unless goods are already moving, in which case a person decides. Two routes carry the event: the `ORDER_CANCELLATION_ACTIVITY` notification, and the 5-minute order poll reading each order's cancel status.

### What happens, by order state

| eBay event | Order state in SMMTA-NEXT | Action |
| --- | --- | --- |
| Buyer requests cancellation | Not picked, no label, no supplier order placed | Approve on eBay (`approveContractCancellation`), set CANCELLED, release stock, cancel any pending supplier order row |
| Buyer requests cancellation | Supplier order already placed | Hold the order, alert a person. Ralawise has no cancel API, so the supplier must be contacted first |
| Buyer requests cancellation | Picked, labelled or shipped | Hold the order if not yet shipped, alert a person. No automatic decline |
| Cancellation completed, by buyer, seller or eBay | Any state before shipped | Set CANCELLED, release stock, void an unused label, add an order note |
| Cancellation completed | Invoiced or shipped | Raise a credit note through the existing service so Luca is reversed; alert a person about the goods |
| Cancellation declined or withdrawn | Held | Release the hold; the order carries on |

Automatic approval can be turned off, in which case every request is held for a person. eBay gives sellers a limited window to answer a request, so a held request raises an alert at once and again after 24 hours.

### Cancelling from our side

"Cancel on eBay" on an order calls `createOrderCancellation` with a reason. The button warns that an out-of-stock cancellation counts against the seller rating. The default limit is 300 such calls a day.

### Stock after a cancellation

Releasing stock raises free stock, which the hourly reconcile sends back to eBay. Released units are not pushed immediately: a short delay avoids reselling a unit while a cancellation is still being disputed.

### Returns and refunds (phase 2)

`ORDER_RETURN_ACTIVITY` opens a return record against the order with eBay's reason and deadline, and alerts a person. Approving, receiving and refunding are done through the GraphQL Return API (`approveReturn`, `recordReturnReceived`, `processReturnRefund`). A refund creates a credit note and returned stock is booked back in. Until phase 2 is built, returns are handled in eBay's Seller Hub and the credit note is raised by hand.

## Delivery charges

eBay cannot ask SMMTA-NEXT for a postage quote at checkout, so real costs are matched in advance. Costs are entered on one admin page. Each cost becomes one eBay postage policy, and each listing is given the policy that matches its source and weight.

### The Delivery costs page

One page with two tables. Warehouse costs come from CleverDeals' own figures; drop-ship costs are what each supplier charges.

**Warehouse stock, by weight**

| Column | Meaning |
| --- | --- |
| Up to (kg) | Upper weight limit of the band |
| Cost | What the buyer pays for the first item, VAT included |
| Each additional item | Optional. Extra charge for each further unit of the same listing; blank means none |

**Drop-ship, per order**

| Column | Meaning |
| --- | --- |
| Supplier | Every supplier taking drop-ship orders, listed automatically |
| Cost per order | One charge, however many units of the listing are bought. VAT included |

- A supplier's cost is prefilled from the delivery charge the shops already use (`suppliers.delivery_charge_gbp`). It is then stored separately, so changing the eBay figure never changes shop delivery.
- Saving a row creates or updates its eBay postage policy through the Account API. Every listing on that policy changes at once.
- Each row is stored against a channel, destination and currency. The page shows the UK only for now; see *Other eBay sites*.

### How a listing gets its cost

- **Drop-ship product**: its supplier's cost per order. Further units cost nothing extra, because they travel in the same parcel.
- **Warehouse product**: the band covering `products.weight`.
- **Dispatch time** shown on eBay comes from the supplier's dispatch SLA, or from one warehouse setting.

A product with no weight, or from a supplier with no cost entered, is held as Not ready.

### Limits of the match

- **Per listing, not per order.** eBay charges postage for each listing in a basket. Two different listings from one supplier are charged that supplier's cost twice, and two warehouse listings sent in one box are both charged. eBay's combined postage setting would fix this, but it applies to the whole account and would also merge charges across suppliers, so it stays off at launch.
- **Weight steps.** A flat cost cannot rise when several units cross into a heavier band. The "each additional item" column covers this.
- **Feedback loop.** A monthly report compares postage charged with the label cost paid on each eBay order, and lists the baskets charged twice, so costs can be corrected from evidence.
- **Regional surcharges** for the Highlands, islands and Northern Ireland are left out of the first version and can be added as an eBay rate table.

## Data model

The integration adds twelve tables and extends three, in Drizzle migrations numbered from `0059`. Scope, rules and delivery costs are keyed by channel and generic to any marketplace; everything prefixed `ebay_` is specific to eBay.

| Table | Purpose | Key columns |
| --- | --- | --- |
| `channel_accounts` | One connected marketplace account; several eBay channels can share it | `provider`, `environment`, `external_user_id`, `refresh_token_enc`, `scopes`, `refresh_expires_at`, `status`, `last_error` |
| `channel_listing_scopes` | What may be listed on a channel | `channel_id`, `level` (everything, store, supplier, category, brand, group, product), `ref_id`, `action` (include, exclude), `note` |
| `channel_listing_rules` | When an in-scope product is listed | `channel_id`, `name`, `source`, `min_free_stock`, `max_price`, `min_price`, `max_snapshot_age_hours`, `store_channel_id`, `supplier_id`, `category_id`, `brand`, `is_active` |
| `channel_delivery_costs` | The Delivery costs page, and the eBay policy for each row | `channel_id`, `destination`, `currency`, `kind` (weight band, supplier), `supplier_id`, `max_weight_kg`, `cost`, `additional_item_cost`, `fulfilment_policy_id` |
| `product_group_channels` | Group-level listing mode | `group_id`, `channel_id`, `listing_mode` |
| `ebay_listings` | One row per eBay listing | `channel_id`, `kind` (single or group), `product_id` or `group_id`, `inventory_item_group_key`, `ebay_listing_id`, `status`, `ebay_category_id`, `delivery_cost_id`, `revisions_today`, `last_error` |
| `ebay_listing_items` | One row per SKU on a listing; also the map from eBay SKU to product | `listing_id`, `product_id`, `sku` (the eBay SKU on that site), `offer_id`, `last_pushed_qty`, `last_pushed_price`, `currency`, `last_pushed_at`, `state` |
| `ebay_category_map` | Our category to an eBay site's category | `channel_id`, `category_id`, `ebay_category_id`, `condition`, `default_aspects`, `size_map` |
| `ebay_order_links` | eBay identity of an imported order | `order_id`, `channel_id`, `ebay_order_id`, `line_items` (our line to eBay line item ID), `buyer_username`, `ship_by`, `currency`, `tax_collected_by_ebay`, `cancel_state`, `fulfilment_pushed_at` |
| `ebay_notifications` | Inbox of webhook events, for duplicate detection and replay | `notification_id` (unique), `topic`, `payload`, `received_at`, `processed_at`, `status` |
| `ebay_order_errors` | Orders that could not be imported | `ebay_order_id`, `reason`, `attempts`, `resolved_at` |
| `ebay_sync_log` | Every outbound call: audit, idempotency, retry | `channel_id`, `entity_type`, `entity_id`, `operation`, `idempotency_key`, `status`, `attempts`, `http_status`, `error`, `request_excerpt`, `response_excerpt` |

Extended tables:

- `product_channels` gains `listing_mode` (auto, always, never), `quantity_cap` and `stock_buffer`.
- `channels` gains `account_id` and, in `config`, the site profile: marketplace ID, currency and language.
- `customers` gains `marketplace_usernames` (JSON), so repeat eBay buyers match one customer.

Every amount in these tables is stored with its currency, and every row with its channel, so a second eBay site needs no schema change.

`products.marketplace_identifiers.ebayItemId` already exists and is kept in step with `ebay_listings` for older code that reads it.

`ebay_sync_log` follows `gl_posting_log`: the idempotency key is fixed per entity and operation, so a retry after a timeout can never create a second listing or a second fulfilment.

## Admin UI

A new **Integrations → eBay** section in `apps/web` replaces the eBay tab of the Marketplace import page. Every screen is backed by ordinary admin routes under `/api/v1/ebay/*`, so the Claude connector can read and act on all of it without extra work.

| Screen | Shows | Actions |
| --- | --- | --- |
| Connection | Account name, sandbox or production, token expiry, today's call counts against limits, state of each switch | Connect to eBay, reconnect, pause everything |
| Scope and rules | Scope entries and listing rules, and how many products each currently covers | Add, edit, turn off; preview the effect of a change before saving |
| Listings | Every listing: status, our quantity beside eBay's, price, delivery cost, last sync, last error | Filter by status; list now, sync now, end, set mode; open on eBay |
| Not ready | Products that pass the rules but fail a check, grouped by reason | Jump to the product or the mapping to fix it |
| Categories and specifics | Our categories against eBay's, required item specifics, size mapping | Map a category, accept eBay's suggestion, set defaults |
| Delivery costs | Warehouse costs by weight, supplier costs per order, and the eBay policy for each row | Add or change a cost; push to eBay |
| Order errors | eBay orders that failed to import, with the reason | Retry, or mark resolved |
| Activity | The sync log: every call, result and retry | Filter by listing, order or failure; replay a notification |

Elsewhere in the admin:

- **Product and group pages** gain an eBay panel: listing mode, quantity cap, status, and List now.
- **Order page** shows the eBay order number, dispatch-by date, whether tracking has been uploaded, and Cancel on eBay.
- **Order list** can be filtered to eBay, with a late-dispatch marker.
- **Daily digest** email gains an eBay block: orders, listings added and ended, errors, drift found overnight.

Three named connector tools are added for frequent questions: `admin_ebay_status`, `admin_ebay_listings` and `admin_ebay_order_errors`. They are listed in `docs/MCP-CONNECTOR.md`, as the existing test requires.

## Reliability

The integration is built so that an eBay outage, a duplicate event or a crashed job can delay work but never lose an order, double-list a product or send a wrong quantity unnoticed.

### Switches

All default to off. Environment settings take effect when the API and worker restart; the Pause switch is instant.

| Setting | Values | Effect |
| --- | --- | --- |
| `EBAY_ENV` | `sandbox`, `production` | Which eBay the client talks to |
| `EBAY_LISTING_MODE` | unset, `dry-run`, `live` | Dry-run does everything except the call, and logs what it would have sent |
| `EBAY_STOCK_PUSH_ENABLED` | true, false | Quantity and price updates |
| `EBAY_ORDER_IMPORT_ENABLED` | true, false | Webhook processing and the poll |
| `EBAY_FULFILMENT_PUSH_ENABLED` | true, false | Tracking upload |
| `EBAY_CANCEL_AUTO_APPROVE` | true, false | Automatic approval of early cancellation requests |
| Pause, in the admin | on, off | Stops every outbound change at once; order import carries on |

### Rules every job follows

- **Idempotent.** Each outbound call has a fixed key in `ebay_sync_log`. Each inbound event is stored by eBay's notification ID before it is processed. Orders are unique on the eBay order ID.
- **Retried with backoff.** pg-boss retries failed jobs at growing intervals, then moves them to the dead-letter queue that `job-failures.ts` already reports.
- **Never retried blindly after an ambiguous result.** A timeout on a publish or a cancellation is checked by reading eBay's state first. This is the rule the supplier order placer already follows.
- **Rate-limit aware.** A REST 429, or a GraphQL reply carrying `RATE_LIMITED`, pauses that API's queue until the window resets. GraphQL signals this inside an HTTP 200, so the client inspects every reply.
- **Token-safe.** Access tokens are refreshed 5 minutes before expiry. A 401 triggers one refresh and one retry. `AUTHORIZATION_REVOCATION` pauses the integration and alerts.

### Expected call volume

As an estimate for 2,000 active SKUs: about 290 order polls a day, a few thousand quantity updates, and under 100 listing changes. That is below 1% of the Inventory API and Fulfillment API limits. The Connection screen shows live usage from the App Insights API.

### Alerts

Sent to `EBAY_ALERT_EMAIL` and shown in the admin:

- An order that fails import after three attempts
- A cancellation request waiting for a person
- An order within 24 hours of its dispatch-by date and not shipped
- Authorisation revoked, or the refresh token within 30 days of expiry
- No successful order poll for 30 minutes
- Any difference found by the nightly check
- A listing ended or blocked by eBay

### Data protection

eBay buyer details are used only to fulfil the order. They are not added to marketing lists or analytics. An account-deletion notice from eBay anonymises that buyer's customer record once the retention period for the order's tax records has passed.

## Other eBay sites

The first build connects eBay UK only. It is structured so that a second site, such as eBay Germany or eBay US, is added through configuration and content, with no change to the listing engine, stock sync or order import.

### How eBay treats its regional sites

eBay runs a separate site per country. One seller account reaches all of them, but almost everything about a listing belongs to one site.

| Aspect | How eBay treats it | What it means for the design |
| --- | --- | --- |
| Account and API access | One seller account and one authorisation cover every site | One connected account serves every eBay channel |
| Listing | Each listing belongs to one site, named on its offer | One channel per site: `ebay-uk` now, `ebay-de` or `ebay-us` later |
| SKU | The Inventory API does not let the same SKU be offered on more than one site ([getOffers reference](https://developer.ebay.com/api-docs/sell/inventory/resources/offer/methods/getOffers)) | Each product needs its own eBay SKU on each site |
| Language | An inventory item is created in one language, and its offer must use the same one | Titles, descriptions and item specifics are held per language |
| Currency | A listing is priced in its site's currency | Every price and cost carries a currency |
| Categories and item specifics | Each site has its own category tree and its own names, such as Colour and Color | Category and size maps are per site |
| Postage, returns and payment policies | Created separately for each site | Delivery costs are per site and destination |
| Orders | One order feed for the account; each order names its site and currency | Import reads site, currency and tax from the order |
| Legal information | Listings sold into the EU or Northern Ireland need manufacturer and EU responsible-person details ([GPSR](https://www.ebay.com/sellercenter/resources/general-product-safety-regulation)); some countries also need packaging registration numbers | Readiness checks are per site |
| Notifications and call limits | Set for the application, shared by all sites | Nothing extra per site |

### Three ways to reach buyers abroad

| Route | How it works | Build effort | Suits |
| --- | --- | --- | --- |
| [eBay International Shipping](https://www.ebay.co.uk/sellercentre/postage/ebay-international-shipping) on UK listings | The UK listing is unchanged. The parcel goes to eBay's UK hub; eBay handles customs, onward delivery and returns. The buyer pays international postage and import charges, and the international selling fee is waived. Items must be in the UK and worth £900 or less. | Very small: recognise hub orders on import | A first step abroad, with no new site |
| Own international postage on UK listings | International services are added to the UK postage policies. CleverDeals ships abroad and handles customs and returns. | Small: destination rows on the Delivery costs page, customs data on labels | Items the hub service excludes |
| Native listings on another eBay site | A separate listing on, say, ebay.de, in German and in euros | Largest: translation, category mapping, policies and legal data for that site | Best sellers, where local search placement matters |

eBay began enrolling UK sellers in International Shipping automatically from August 2026, so the first route may already apply to the account. Whether a drop-ship supplier's parcel can be sent to the hub needs testing before it is relied on.

### Built now, so a site can be added later

These cost little in the first build and are expensive to retrofit:

1. **One channel per eBay site, one account behind them.** Scope, rules, quantity caps, delivery costs, category maps and listings are all keyed by channel.
2. **A site profile per channel.** Marketplace ID, currency, language, tax handling and the list of readiness checks live in one profile. No `EBAY_GB`, `GBP`, `en-GB` or 20% appears anywhere else in the code, and a test fails the build if one does.
3. **An eBay SKU map.** `ebay_listing_items` stores the SKU used on each site. The UK uses the stock code; another site would use the stock code plus a suffix such as `-DE`. Order import finds the product through this map, not by matching the stock code.
4. **Currency on every amount.** Orders already carry `currency_code`, and a `currencies` table with exchange rates exists.
5. **Destination on delivery costs.** Rows are stored by channel and destination; the page shows only the UK.
6. **Order import that assumes nothing.** Site, currency, VAT treatment and any tax eBay collected are read from the order. Today the import hard-codes `STANDARD_VAT_20`.
7. **Stock shared across sites.** The quantity formula runs per channel, and a sale on one site triggers the immediate push to every other site listing that product.

### Left until a site is added

- **Translations.** Titles, descriptions and item specifics per language, drafted by the existing LLM integration and approved in bulk.
- **Foreign-currency pricing.** A channel rule of exchange rate, uplift and rounding, with a per-product override.
- **Category and size maps** for the new site, and its postage, returns and payment policies.
- **Legal data.** Manufacturer address and EU responsible person held against each manufacturer; packaging registration numbers held against the account. `country_of_origin` and `hs_code` already exist on products.
- **Customs data on labels**, passed to the courier integration.
- **Supplier reach.** A "ships to" setting per supplier, so drop-ship products are kept off sites the supplier does not deliver to.
- **Tax.** VAT registration and reporting for sales into the EU or the US is a question for the accountant, not something the integration decides.

### Adding a site, once the above exists

1. Create the site's policies on eBay and add a channel with its profile.
2. Map categories and sizes for that site.
3. Translate content for the products in scope.
4. Set the pricing rule and delivery costs.
5. Set scope and rules, then pilot with a few listings.

New code at that point is limited to translations, foreign-currency pricing and customs data.

## Suggested improvements

The original seven requirements would produce a working link; these additions are what make it safe to leave unattended and profitable to run. The first seven are already written into this spec. The rest are optional and ordered by value.

### Already in this spec

| Improvement | Why it matters |
| --- | --- |
| Tracking upload to eBay (R8) | Without it eBay records late dispatch, which lowers seller level and search placement |
| Stock pushed on change, not only hourly | Closes the window in which the last unit sells on both eBay and a shop |
| Quantity cap, channel buffer and hysteresis | Protects against stale supplier stock, stops listings flapping, and keeps inside eBay's 250 revisions a day |
| Supplier snapshot age in the drop-ship rule | A Ralawise sweep takes about 7 hours; an old figure should not put a product on eBay |
| Readiness checks with a "Not ready" list | eBay rejects listings missing item specifics, sizes or identifiers; a list of reasons is quicker to work through than failed calls |
| Dispatch time per source | A supplier parcel and a warehouse parcel get honest, different delivery estimates |
| Dry-run mode, kill switch and full call log (R9) | The first live listings and cancellations can be watched before they are trusted |

### Worth adding

| # | Improvement | Why it matters | Size |
| --- | --- | --- | --- |
| 1 | **Fee-aware eBay pricing with a margin floor.** A channel pricing rule sets the eBay price from cost, eBay's fee for the category and postage; a product whose margin falls below a floor is not listed. | eBay's final value fee comes out of every sale. Listing at shop prices can turn a thin drop-ship margin negative. Cost data already exists in `landed_cost_pence` and `supplier_products`. | Medium |
| 2 | **Returns and refunds sync** (the phase 2 in *Cancellations*). | Credit notes and Luca stay right without retyping; return deadlines are not missed. | Medium |
| 3 | **eBay fees and payouts into Luca** through the Finances API. | True profit per order and per channel; payouts reconcile to the bank automatically. | Medium |
| 4 | **Buyer messages in the admin.** The `BUYER_QUESTION` and `NEW_MESSAGE` topics feed the existing inbound module; the existing agent drafts a reply for approval. | Response time counts on eBay, and questions currently sit in a separate inbox. | Medium |
| 5 | **Generated titles and item specifics.** The existing LLM integration drafts an 80-character title and fills item specifics from product data, for a person to approve in bulk. | Titles written for the shops are not written for eBay search, and item specifics are the bulk of listing preparation for 100,000 clothing SKUs. | Medium |
| 6 | **Adopt existing eBay listings.** If the account already has listings, match them by SKU and convert them with eBay's migration call instead of creating duplicates. | Keeps sales history and avoids duplicate-listing penalties. | Small |
| 7 | **Seller performance on the dashboard.** Late dispatch rate, defect rate and seller level from the Analytics API, with the `SELLER_STANDARDS_PROFILE_METRICS` topic as the alert. | Problems show before eBay restricts the account. | Small |
| 8 | **Promotions.** Promoted Listings and multi-buy discounts through the Marketing API, driven by margin. | Paid placement where the margin supports it; volume discounts mirror the shops' carton pricing. | Medium |
| 9 | **A marketplace-neutral listing layer.** The rules engine, listing states and stock sync sit behind a `MarketplaceListingConnector` interface, with eBay as the first implementation. | Amazon and Etsy connectors already import orders; they could reuse the listing engine instead of repeating it. | Small if done from the start |
| 10 | **Postage-inclusive pricing as a delivery cost option.** A cost row can be folded into the item price, with free postage shown. | Simpler for buyers on low-cost items, and removes the mixed-basket overcharge. | Small |

Items 1 and 9 are the two to decide now, because they change the design of the first build. The others can follow.

## Build plan

The executable form of this plan is `docs/ebay/EBAY_BUILD_PROMPTS.md`: thirteen sections (0 to 12) run unattended by Claude Code, each ending in tests and a bug-fix pass. The table below is the outline those sections follow; the production pilot in row 11 is a checklist for a person, written into `docs/ebay/HANDOVER.md` by the last section.

The work is eleven build prompts, each one branch, one pull request and one release tag, run in order against eBay's sandbox. Production is not touched until prompt 11. Each prompt includes its own admin screens and tests, to the testing standard already used for the storefront build.

| # | Prompt | Builds | Done when |
| --- | --- | --- | --- |
| 1 | Foundation | `integrations/ebay/` client with REST and GraphQL transports, OAuth connect and callback, token store, `channel_accounts`, `ebay_sync_log`, site profile for the UK, settings, Connection screen | The sandbox account connects from the admin; a token refresh is logged; unit tests cover 401, 429 and `RATE_LIMITED` handling |
| 2 | Notifications | Public webhook route with challenge reply and signature check, `ebay_notifications` inbox, subscriptions, account-deletion and revocation handlers | eBay's test notification is received, verified and stored once when sent twice |
| 3 | Mapping | Category map with Taxonomy lookups, item specifics, size map, the Delivery costs page with policy creation, inventory locations, their three screens | A cost saved on the Delivery costs page exists as a policy in the sandbox; a category shows its required item specifics |
| 4 | Single listings | Listing scope, rules table and engine, readiness checks, listing states, `ebay-listing-evaluate`, publish and end, dry-run, Rules, Listings and Not ready screens | A qualifying sandbox product is listed within one cycle; a product out of scope is never listed; a product set to Never is ended; dry-run makes no calls |
| 5 | Variation listings | Inventory item groups, per-colour images, size normalisation, splitting of large groups, group-level mode | A size and colour group publishes as one listing; a group over the cap splits into two |
| 6 | Stock and price sync | Quantity formula, `ebay-stock-push`, hourly `ebay-stock-sync`, nightly `ebay-drift-check`, revision counter | A stock adjustment reaches the sandbox listing within 1 minute; a second run with no changes makes no calls |
| 7 | Orders | `ebay-order-import`, `ebay-order-poll`, mapping changes, fulfilment decision, allocation, `order.paid` with source, email suppression, order errors screen | A sandbox purchase appears allocated within 60 seconds; delivering the same order by webhook and poll creates one order; an unknown SKU lands in the errors list |
| 8 | Tracking | `ebay-fulfilment-push`, carrier map, split parcels, supplier-shipped path, late-dispatch alert | Shipping the order puts tracking on the sandbox order within 5 minutes |
| 9 | Cancellations | Cancellation topic handler, decision table, automatic approval, holds, Cancel on eBay, poll fallback | Each row of the decision table has a passing test; a sandbox cancellation releases stock |
| 10 | Operations | Alerts, digest block, Activity screen, connector tools, runbook in `docs/ebay/`, CLAUDE.md section | Every alert can be triggered in a test; the runbook covers connect, pause, replay and reconnect |
| 11 | Pilot | Production keyset, real policies, 10 listings chosen by hand, in live mode with the rules off | Seven days with no oversell, no missed order and no unexplained drift; then rules are switched on for one category, then all |

### Order of work

Listings come before orders because the sandbox needs a listing before a test purchase can be made. Stock sync is built before orders so that no listing exists without its quantity being maintained.

### Before prompt 1

The items under *Set up on the eBay side* for the sandbox: keyset, redirect URL and test users. No open question blocks prompt 1.

### Tests

- Unit tests for the rules engine, the quantity formula, the cancellation decision table and every mapper, with eBay replies as fixtures.
- A fake eBay client, like the existing Mollie and OpenRouter fakes, so CI needs no network.
- A sandbox smoke script per prompt, run by hand before each tag.

## Open questions

None of these blocks prompt 1. Each is needed by the prompt shown in brackets.

- [ ] **Webhook address** (prompt 2). Is `https://admin.cleverdeals.net/api/webhooks/ebay` acceptable as the public endpoint?
- [ ] **Returns policy and dispatch time** to publish on eBay for warehouse stock (prompt 3). Supplier dispatch times come from each supplier's existing SLA.
- [ ] **Does "price less than £50" apply to both rules or only to warehouse stock?** (prompt 4). The spec assumes both, on the VAT-inclusive eBay price.
- [ ] **eBay price policy** (prompt 4). Same as the shops, or raised to cover eBay's fees (improvement 1)?
- [ ] **The eBay seller account** (prompt 4). Is it a business account with business policies on? What are its selling limits, and does it already hold live listings that should be adopted?
- [ ] **VAT rate per product** (prompt 7). Where is a zero-rated product recorded today? The products table has no VAT rate column, and the current eBay mapping assumes 20%.
- [ ] **Overseas buyers at launch** (prompt 7). eBay may already have enrolled the account in International Shipping. Leave it on, so UK listings can sell abroad through eBay's hub, or exclude other countries until the UK flow is proven?
- [ ] **Automatic approval of early cancellation requests** (prompt 9): on or off at launch?

## Sources

eBay documentation read on 6 and 7 December 2026:

- [API call limits](https://developer.ebay.com/develop/api/sell/api_call_limits)
- [Modern APIs migration guide](https://developer.ebay.com/develop/guides/sell/modern-apis-migration-guide)
- [Listing creation guide](https://developer.ebay.com/develop/guides/sell/listing-creation)
- [bulkUpdatePriceQuantity](https://developer.ebay.com/api-docs/sell/inventory/resources/inventory_item/methods/bulkUpdatePriceQuantity)
- [Notification API overview](https://developer.ebay.com/api-docs/commerce/notification/overview.html) and [notification topics](https://developer.ebay.com/develop/api/sell/notification_events)
- [Developers Program Q3 2026 newsletter](https://developer.ebay.com/updates/newsletter/q3_2026)
- [Postage rate tables](https://www.ebay.co.uk/help/selling/posting-items/using-postage-rate-tables?id=5459) (eBay UK seller help)
- [eBay International Shipping](https://www.ebay.co.uk/sellercentre/postage/ebay-international-shipping) (eBay UK Seller Centre)
- [getOffers](https://developer.ebay.com/api-docs/sell/inventory/resources/offer/methods/getOffers), for the one-site-per-SKU limit. Read from search results; the page itself would not load.

The codebase was read from `github.com/roger296/smmta-next` at commit `29793ae`. OAuth token lifetimes, the variation cap and the account-deletion requirement are from general knowledge of the platform and should be confirmed during prompt 1.
