# eBay integration — build log

Branch: `feat/ebay-integration` (created from `main` at `9e4ae3f`; pushes to it succeed from this cloud session).

Environment for this run: a cloud VM with no Docker daemon, so Postgres 16 runs as the system service (`service postgresql start`) with role `smmta`, databases `smmta_next` and `filament_test`. No eBay credentials are present (decision B27): every test uses the fake.

## Section 0 - Discovery, baseline and reference - DONE 2026-12-07T08:22:25Z
Built:
- docs/ebay/CONTEXT.md (codebase survey, baseline, reference list), BUILD_LOG.md, BLOCKERS.md, IDEAS.md
- docs/ebay/reference/: Inventory, Fulfillment, Account v1/v2, Notification, Taxonomy, Metadata, Media OpenAPI documents; eBay_Graph.graphqls (Cancellation API); six notification topic payloads
- EBAY_* keys in apps/api/src/config/env.ts (strict booleans, enums with empty = unset) and .env.example
- Folders apps/api/src/integrations/ebay, src/modules/ebay, scripts/ebay, test/fixtures/ebay with READMEs; `npm run test:ebay`
Decisions taken:
- The eBay switches use a strict boolean parser that fails the boot on an unrecognised value ("refusing unknown values"), unlike envBool, which falls back to the default.
- No Docker daemon in this VM: Postgres 16 runs as the system service with role smmta.
- The gate is judged with `turbo run typecheck lint:ts test --continue` against the recorded baseline, because the baseline itself fails (BLOCKERS B-0.1).
Tests: 2 added (switch defaults; unknown values refused); gate equals baseline (6 typecheck errors and 12 OpenRouter spend-cap failures, all pre-existing); 0 skipped
Bug-fix pass: 0 found, 0 fixed
Commit: acae52b

## Section 1 - Client, connection, sync log and site profile - DONE 2026-12-07T08:45:23Z
Built:
- Migration 0059_ebay_foundation: channel_accounts, channels.account_id, ebay_sync_log, ebay_oauth_states, ebay_alerts (with a partial unique index: one open alert per cause)
- apps/api/src/integrations/ebay/: ebay.types.ts (EbayGateway: listing half + order half), rest-transport.ts, graphql-transport.ts, ebay-auth.ts, rate-limits.ts, errors.ts, apis/{inventory,account,taxonomy,fulfillment,cancellation,notification}.ts, ebay.client.ts, ebay.fake.ts (FakeEbay, FakeEbayAuth), index.ts (factory)
- apps/api/src/modules/ebay/: site-profile.ts, channel-settings.ts, ebay-channels.ts, token.service.ts, sync-log.ts (runLogged, recordCall, redact), guard.ts, alerts.ts, connection.service.ts, ebay.routes.ts, bootstrap.ts, token-check.ts, jobs/{schedule,handlers}.ts, testing.ts
- apps/api/scripts/ebay/bootstrap-ebay-channel.ts (run against the test and development databases)
- Admin: apps/web/src/features/ebay/{api.ts,connection-panel.tsx,ebay-nav.tsx}, route /integrations/ebay, eBay card on the Integrations page
- Job ebay-token-check (daily 06:40 UK) in the registry
Decisions taken:
- Two tables beyond SPEC § Data model: ebay_oauth_states (the single-use consent state) and ebay_alerts (the alert records sections 2-9 raise and section 10 sends). Both additive.
- The consent callback is public at GET /api/ebay/oauth/callback (the browser arrives from eBay without our token), outside /api/v1 so the connector cannot reach it; it is protected by an HMAC-signed, stored, single-use, 15-minute state.
- Pause lives in channels.config.paused; channel settings (caps, buffers, policies, carrier map...) in channels.config.settings with defaults in channel-settings.ts.
- Guard kinds: listing and setup (postage policies, locations) follow EBAY_LISTING_MODE, so nothing changes the seller account while listing is off and dry-run records instead; notification setup has no switch of its own but stops on Pause; order-import needs EBAY_ORDER_IMPORT_ENABLED and ignores Pause.
- Transport retries: GET/PUT/DELETE, withdraw and bulkUpdatePriceQuantity (absolute values) are repeatable and retried on 5xx/timeout within a bound; any other POST is ambiguous on 5xx, timeout or an unreadable reply. A refused connection (ECONNREFUSED, ENOTFOUND) is a plain failure.
- The access token is cached encrypted in channel_accounts so the API and worker share it; every refresh is written to ebay_sync_log (api identity).
- The fake gateway asks the token store for a token on each call, so a revoked account stops calls in tests exactly as it would live.
- Test-database hygiene before each gate (CONTEXT.md, Baseline): today's llm_log rows and the email_rate_limit buckets are cleared, because pre-existing tests leave them in a state that fails later runs.
Tests: 51 added in the API (transports 16, auth and cancellation mapping 6, token store / sync log / guard 19, routes 8, site literals 2) and 7 in the admin; gate equals baseline (6 typecheck errors, 12 spend-cap failures); web lint and tests pass (158); 0 skipped
Bug-fix pass: 2 found, 2 fixed, each with its regression test: (1) concurrent callers could start two token refreshes because each awaited a database read before joining the shared refresh; (2) a forced refresh after a 401 could hand back the token eBay had just refused, if another caller refreshed in the previous 5 seconds. Both are in the section commit, as they were found before it was made.
Commit: 1356fca

## Section 2 - Notification endpoint and inbox - DONE 2026-12-07T08:56:08Z
Built:
- Migration 0060_ebay_notifications: ebay_notifications (unique notification_id), customers.marketplace_usernames (needed here by B30; section 7 uses it for matching)
- apps/api/src/modules/ebay/webhook.routes.ts: GET challenge, POST with raw-body signature check; at /api/webhooks/ebay and /api/v1/webhooks/ebay
- notification-signature.ts (challenge digest, header parsing, PEM normalisation, one-hour key cache), inbox.ts (store, process, replay, handler registry, revocation / deletion / return / inquiry handlers), subscriptions.ts, order-links.ts
- Domain event ebay.notification_received -> queue ebay-notification-process (registry, retry policy, worker handler)
- Admin routes: POST /ebay/channels/:id/notifications/setup, GET /ebay/notifications, POST /ebay/notifications/:id/replay
- Admin: "Set up notifications" button and the notifications list with Replay (features/ebay/notifications-card.tsx)
Decisions taken:
- Only order topics (ORDER_*) wait while EBAY_ORDER_IMPORT_ENABLED is off (status held, replayable). AUTHORIZATION_REVOCATION and MARKETPLACE_ACCOUNT_DELETION are processed regardless, because pausing on revocation and honouring deletion are safety and legal duties.
- A revocation notice that names no account we know revokes every connected eBay account (one deployment is one business), the safe side.
- MARKETPLACE_ACCOUNT_DELETION is registered on the keyset in eBay's developer portal, not through the Notification API, so set-up subscribes the other five topics; the handover lists the portal step.
- An account-deletion notice for a buyer we have never seen is stored and marked processed; nothing else is kept about them (IDEAS: check pending notices when a new eBay customer is created).
- A verified notification whose body is not JSON, or has no notification id or topic, is answered 400 and not stored.
- Until ebay_order_links exists (section 7), an eBay order is found by third_party_order_id with source channel EBAY.
Tests: 18 added in the API (challenge vector computed independently, signature accept/refuse/key cache, three deliveries stored and processed once, unhandled then replayed, held while import is off, failed handler, revocation, deletion, return note and alert, set-up idempotent / refused / recreated, sign-in rules) and 2 in the admin; gate equals baseline (the 12 spend-cap failures varied by file order: this run had sms.test.ts "a storefront records a ticked Text me offers box" (409) instead of messaging.test.ts compose; it passes on its own repeatedly and touches no eBay code); web tests pass (160); 0 skipped
Bug-fix pass: 2 found, 2 fixed with tests: (1) the account-deletion update passed the ids as a parameter list, not a Postgres array, so it failed; (2) the destination's idempotency key was not scoped to the account, so after a reconnect or a destination deleted on eBay, set-up reused a stale destination id instead of creating one.
Commit: 0229541

## Section 3 - Category mapping and delivery costs - DONE 2026-12-07T09:08:54Z
Built:
- Migration 0061_ebay_mapping: channel_delivery_costs (partial unique indexes: one row per supplier, one band per weight limit), ebay_category_map
- apps/api/src/db/schema/marketplace-listing.ts (channel-keyed listing tables; section 4 adds scope and rules here)
- modules/ebay/delivery-costs.service.ts (list with prefilled supplier rows, saveBand / replaceBands / saveSupplierCost / remove, validateBands, resolveFromRows / resolveDeliveryCost, policyFor, pushPolicy)
- modules/ebay/setup.service.ts (sellerPolicies, ensureLocations with derived keys stored in channels.config.locationKeys)
- modules/ebay/categories.service.ts (list, suggestions, setMapping, removeMapping, aspects with a 7-day cache, setSizeMap, sizeReport, mapSize)
- modules/ebay/mapping.routes.ts (delivery costs, policies, shipping services, locations, categories, aspects, sizes)
- Admin: Delivery costs screen (features/ebay/delivery-costs.tsx), Categories and specifics screen (categories-panel.tsx), payment / returns policy pickers and "Create stock locations on eBay" on Connection (policy-pickers.tsx), channel picker for more than one site
Decisions taken:
- Postage policies and locations are "setup" calls: they follow EBAY_LISTING_MODE (refused while it is unset, recorded only in dry-run) and stop on Pause. Saving a cost always saves it here; the push result (or the reason it was not sent) is returned alongside.
- A weight band's cost must be more than zero (the runbook's "amounts are positive"); "each additional item" may be zero or blank. Free postage would need a decision (IDEAS).
- Policy names: "SMMTA up to <w> kg GB #<row id>" and "SMMTA <supplier> per order GB #<row id>", within eBay's 64 characters.
- Drop-ship policies charge nothing for additional units (same parcel); warehouse policies use the band's "each additional item".
- Inventory location keys: wh-<name>-<8 id chars> and sup-<slug>-<8 id chars> (36 characters at most). A warehouse or supplier with no postcode or town is skipped with the reason shown, not guessed. Supplier addresses prefer a WAREHOUSE-type address.
- products.weight is read as kilograms (the Google feed treats it so).
- Changing a category's eBay category forgets its cached specifics, size aspect and size map, because they belong to the old category.
- A size counts as mapped when the size map names it, or eBay's allowed values contain it exactly, ignoring case. That is a match, not a guess; anything else is reported unmapped.
Tests: 19 added in the API (band edges and reasons, validation, supplier prefill and independence both ways, one create then no call then one update, ambiguous create reconciled, dry-run and refused, route saves and pushes, seller policies, locations idempotent and skipped, category map/change/remove with suggestions, aspect cache and refresh after the TTL, sizes by map / by eBay list / case / unmapped, distinct policy names) and 6 in the admin; gate equals baseline; web tests pass (166); 0 skipped
Bug-fix pass: 1 found, 1 fixed with its test: policy names were cut at 64 characters, so two suppliers with long names sharing their first 64 characters got the same name; eBay refuses the second, and the timeout reconcile (which finds a policy by name) could have given one supplier's listings the other's postage policy. Names now end with the row's short id.
Commit: 96db192

## Section 4 - Listing scope, rules and single listings - DONE 2026-12-07T09:37:11Z
Built:
- Migration 0062_ebay_listings: channel_listing_scopes, channel_listing_rules (seed_key for the defaults), product_group_channels, product_listing_settings, ebay_listings, ebay_listing_items (the SKU map; one live listing per SKU and per product)
- Pure modules: scope.ts (precedence resolver), rules.ts (rules, hysteresis, DEFAULT_RULES), readiness.ts, lifecycle.ts (state machine), quantity.ts (the formula, used for the first quantity), content.ts (title cut, HTML sanitising, https images, GTIN, item specifics)
- listing-facts.ts (batched facts: availability, channel price mirroring getChannelPrice, storefront membership mirroring the storefronts' rule, supplier snapshot age, modes, duplicate stock codes), listing-context.ts, listing-engine.ts (decideSingle, buildSingleContent, contentSource), scope.service.ts (CRUD, batched scope facts, preview, coverage, default rules, rules CRUD), evaluate.service.ts (ebay-listing-evaluate), publish.service.ts (ebay-listing-publish), listing.routes.ts
- Domain event ebay.listing_publish_requested -> queue ebay-listing-publish; scheduled ebay-listing-evaluate at :05; bootstrap seeds the two default rules (no scope entries)
- Admin: Scope and rules (preview before save), Listings (status filter, search, Check now, Open on eBay), Not ready (grouped by reason), eBay tab on the product page (mode, cap, List now, End listing)
Decisions taken:
- Product-level listing mode, quantity cap and stock buffer live in a new table, product_listing_settings, not on product_channels as SPEC says: a product_channels row for eBay would make a product with no other rows "offered only on other channels" and take it off every storefront (runbook D4).
- Default rules are seeded by the bootstrap script (idempotent on seed_key), not by the migration, so a person's later edits or deletions are never overwritten.
- Hysteresis covers stock thresholds and supplier snapshot age; price, narrowing filters, scope and mode still end a live listing.
- "List now" evaluates the product with the rules skipped (scope, Never, stock and readiness still apply) and publishes at once. "End listing" sets the mode to Never and ends at once, so the next hourly run does not list it again.
- A live listing that becomes Not ready (an image removed, a mapping changed) stays live with the reasons shown; its content is not revised until it is ready again.
- A listing in Error is retried only when its content changes or a person presses List now; eBay refusing the same content each hour would only add errors.
- The incremental pass watches out-of-stock (30-day end) and queued listings plus anything changed; active unchanged listings are not looked at. A change to scope, rules, a category map or a delivery cost makes the run a full pass; the full pass also runs at 02:00 site time.
- Listing content is hashed without quantity and price (the stock sync carries those), so a stock change never counts as a revision.
- Relative image paths are made absolute against ADMIN_BASE_URL (BLOCKERS B-4.2). Warehouse listings use the first warehouse location key.
- Listing links come from a new site-profile field, viewItemUrlBase.
Tests: 118 added in the API (98 pure: scope table with every level and every tie, rules, hysteresis, every readiness reason, state machine, content; 20 integration: scope in and out, store membership and a new store, preview equals save, Always, Never, group mode with product override, hysteresis to zero, unchanged / changed / nightly, 30 days out of stock, Not ready reasons, publish twice, ambiguous create, refusal to Error, dry-run, refused and paused, price and currency, refused revision then out of scope) and 7 in the admin; gate: typecheck baseline (6); all eBay tests pass in the full run; 17 failures elsewhere, all either baseline (spend cap) or order-dependent and passing alone on a fresh database (pools.routes, interest, preorder, pricing: each 100% alone; BLOCKERS B-4.1); web tests pass (171); 0 skipped
Bug-fix pass: 3 found, 3 fixed with tests: (1) a live listing whose revision eBay refused (status Error) was treated as not live, so leaving scope only marked it not eligible and the listing stayed up on eBay unmaintained; (2) with no stock anywhere a warehouse-only product's source flipped to "supplier", making its delivery cost unresolvable, so the listing never showed Out of stock and the 30-day end could not start; (3) the evaluate job used the en-GB locale literal for date formatting, caught by the site-literal test.
Commit: 85b8243

## Section 5 - Variation listings - DONE 2026-12-07T09:51:26Z
Built:
- apps/api/src/modules/ebay/group-engine.ts (decideGroup, splitByColour, aspectNameFor, priceAllowed, groupItemKey), group-facts.ts (loadGroupInputs, groupIdsOf)
- evaluate.service.ts: groups are decided together (applyGroupPart); singles path unchanged for ungrouped products and for groups that stay as singles
- publish.service.ts: publishGroup (variant items and offers, removals at quantity zero then dropped from the group then their offers deleted, the item group, publish by group, end by group)
- EngineContext gains supplierHandlingDays (B12) for the slower-source choice
- Routes: GET /ebay/channels/:id/groups/:groupId, PUT .../groups/:groupId/settings; admin eBay panel on the product group page (features/ebay/group-panel.tsx)
- Fixtures: test/fixtures/ebay/group-clothing.json, group-filament.json
Decisions taken:
- "Eligible member" for the first-listing rule means a variant that would be on the listing (in scope, not Never, priced within a rule, ready). A group is first listed as one listing when at least one member meets the rules and at least two are eligible; with one, that product is listed singly. This reading makes "one variant over threshold lists the group; the others at zero" and "a group with one eligible member is a single listing" agree.
- A group with no attribute axes is never a variation listing; its members are listed singly.
- While any member has a live single listing, the group stays as single listings (no silent conversion). Converting is left to a person (IDEAS).
- A member moving in from another group counts towards the two-variant minimum while it waits to leave its old listing, so the group does not list its other member singly in the meantime.
- Groups over the cap are split by colour; with no colour axis (sizes only) the same split runs on an empty colour, which keeps all variants together up to the cap. A single colour larger than the cap stays together in one part (eBay will refuse it; it then shows as Error).
- Postage for a mixed group: the source with the longest dispatch time, then the higher cost, sets the policy and the stock location for every variation.
- Variant images and the variation grid are ordered by colour, then size (sizes.ts ordering), so the item group is deterministic.
Tests: 17 added in the API (11 pure: clothing and filament groups against fixtures, one over threshold lists the group, none over threshold, unmapped size, mispriced / Never / out of scope left out, singles not converted, slower dearer postage, 260 variants split in two and a new colour moves nothing, determinism, a moving member counts; 5 integration: the grid with prices and quantities, buying one variation, add / remove / move keep the listing id, singles not converted, all excluded ends) and 1 in the admin; gate: typecheck baseline (6); all eBay tests pass in the full run; failures elsewhere are baseline (spend cap) or the order-dependent pools / interest / preorder / pricing files, each re-checked alone on a fresh database and passing; web tests pass (172); 0 skipped
Bug-fix pass: 2 found, 2 fixed with tests: (1) when a product moved between groups, the destination group listed its other member singly during the move and then refused to become a variation listing; (2) after the eligibility change, a group with no variation axes tried to become a variation listing and stalled as Not ready.
Commit: 4680519

## Section 6 - Stock and price sync - DONE 2026-12-07T10:14:57Z
Built:
- Migration 0063_ebay_stock_sync: ebay_listing_items.push_requested_at (+ index)
- apps/api/src/shared/events/stock-level.ts (emitStockLevelChanged) and the domain event stock.level_changed -> queue ebay-stock-push
- Hooks (emit only): ReservationService.createReservation (warehouse lines, same transaction), StockItemService.allocateToOrder (straight after; inside the caller's transaction if any), StockItemService.adjust ADD and REMOVE (same transaction), NotificationService.swapToWarehouse (same transaction), supplier poll (per chunk, products whose supplier stock changed)
- modules/ebay/stock-sync.service.ts: loadLiveItems, targetsFor, planUpdates, sendUpdates (25 SKUs per call, per listing), refreshListingStatus (Active / Out of stock), markForPush, processPushes, reconcile, handleStockLevelChanged, driftCheck, anonymiseDeletedBuyers, runStockSync, runDriftCheck
- Scheduled ebay-stock-sync (:25) and ebay-drift-check (03:30 UK); routes POST /ebay/channels/:id/listings/:listingId/sync, POST /ebay/channels/:id/sync, GET /ebay/channels/:id/drift; Sync now in the Listings table and the product panel
Decisions taken:
- Paths that RAISE free stock (reservation release and expiry, deallocation, line edits, storefront cancellation, goods in, GRN) emit nothing: increases travel with the hourly reconcile, as the spec intends. Serial scan and transfers are net zero and are left alone. Stocktake import goes through adjust, so it is covered.
- The event is written only for products with a live eBay listing item (one indexed existence check inside the same transaction). A deployment or product with nothing on eBay adds nothing to the outbox or the job queue.
- allocateToOrder updates units one by one with no transaction of its own; its event is written straight after (inside the caller's transaction when there is one).
- Push passes, reconciles and drift corrections for one channel hold one advisory lock and wait for each other, so two pushes never overlap and a mark made during a pass is never lost; a burst of changes is still one call, because later passes find nothing left.
- A supplier poll's event also runs the reconcile for those products (increases and prices), which is how "a completed supplier poll queues the same work for that supplier's SKUs" is met.
- Each variation updated counts as one revision against its listing (a bulk call and a group republish both count per variation), so the soft limit protects large variation listings.
- The drift report is stored in channels.config.driftReport (at most 200 differences) and raises one drift_found alert per channel per day.
- B30: an anonymised buyer's customer record loses its name and email, and its eBay entry is replaced by "deleted" with the dates kept; orders are kept for the tax records.
- Test hygiene: eBay test rigs delete the outbox events they created, because nothing dispatches events during tests and the existing dispatcher test reads the 100 oldest pending events.
Tests: 27 added in the API (11 formula cases; no event for an unlisted product; reservation, allocation and write-off each emit once and not on rollback; supplier poll emits for changed products only; last unit allocated reaches zero in one cycle and the listing stays live as Out of stock then Active; increase waits for the reconcile; 20 changes one pass; two pushes do not overlap; a second reconcile makes no calls; price change by reconcile and Sync now; revision limit and midnight reset; drift corrected and reported; switch off and Pause stop pushes; rate limit pauses and resumes; variation revisions counted per variation) and 1 in the admin; gate on a fresh database: typecheck baseline (6); 8 failures, all in the baseline spend-cap list; all eBay tests pass; web tests pass (173); existing storefront, products, orders, workers and notification suites pass unchanged (290 tests run before the hooks were merged); 0 skipped
Bug-fix pass: 3 found, 3 fixed with tests: (1) revisions were counted once per bulk call instead of once per variation, so the soft limit came far too late on variation listings (and the group publish the same); (2) the push pass skipped when another held the lock, so a mark made as a pass finished could wait an hour, and the reconcile did not take the lock at all; (3) stock.level_changed was written for every reservation and allocation even with nothing on eBay, filling the outbox (it broke the existing dispatcher test, which reads the oldest 100 pending events).
Commit: f9d78c3

## Section 7 - Order import - DONE 2026-12-07T10:33:43Z
Built:
- Migration 0064_ebay_orders: ebay_order_links (unique per channel and eBay order id, and per order), ebay_order_errors (one open row per eBay order). customers.marketplace_usernames came in 0060.
- OrderService.create gains an optional third argument, CreateOrderOptions: grossPricing (VAT inside the price, storefront convention), extra order columns in the same insert, per-line source / supplier / line reference, and an inTransaction hook. No option: exactly as before.
- MarketplaceService.importResolvedOrder (lines already resolved; customer by marketplace username, then email, else new; the username remembered) beside the unchanged importOrders.
- modules/ebay/order-mapper.ts (mapEbayOrder, vatRateFor), order-import.service.ts (importEbayOrder, importWithAttempts, recordImportFailure, retryImport, markErrorResolved, listOrderErrors, pollOrders, runOrderPoll, queueImport, hooks for section 9), order-notifications.ts (ORDER_CONFIRMATION handler), ebay-orders.routes.ts
- Domain event ebay.order_import_requested -> queue ebay-order-import (three attempts); scheduled ebay-order-poll every 5 minutes, which first replays ORDER_CONFIRMATION rows left unhandled or held
- AttributionService.processOrder skips EBAY orders (no email contact, interests or marketing; B21). The dispatch email already skips marketplace orders.
- Removed: integrations/marketplace/ebay.connector.ts, the EBAY branch of POST /import/marketplace, the eBay tab of the Marketplace import page (B24). Shopify and Etsy unchanged.
- Admin: Order errors screen (Retry, Mark resolved), eBay card on the order page (eBay order number, dispatch-by with a due-soon flag, buyer username, tracking, cancellation), eBay filter on the order list
- Site profile gains vat.standardTreatment and vat.collectedByMarketplaceTreatment, so no VAT treatment literal sits in the integration
Decisions taken:
- eBay orders are stored VAT-inclusive (the storefront convention, which invoices already recognise) through the new opt-in grossPricing option, rather than changing OrderService.create for everyone: Amazon, Etsy and Shopify also pass VAT-inclusive prices and get VAT added on top today (BLOCKERS B-7.2), but D4 forbids changing their behaviour.
- A line no source can cover does not stop the import: the order is created (eBay has taken payment), held with the reason (holder "ebay"), and an urgent alert is raised. A line the warehouse holds only part of is held the same way, because lines are never split.
- Warehouse lines are allocated from the default warehouse first, then the others; the order goes to ALLOCATED (with order.allocated, so the label rule behaves as for other orders) only when every warehouse line is fully allocated and nothing is held. Drop-ship lines are not allocated.
- An order already cancelled on eBay when first seen, or not yet paid, is not imported.
- The poll calls the import directly (the same function the job runs), one poll per seller account, and advances its watermark once the order list has been read without an error; individual import failures go to Order errors and do not hold the watermark back.
- Imports are serialised per eBay order id with an advisory lock, and the unique link row, written in the order's transaction, is the final guard against a double import.
- Delivery VAT is the standard rate unless every line is zero-rated. When eBay collected the tax itself, lines carry no VAT (BLOCKERS B-7.1).
- Unit prices are stored to the penny; when a promotion does not divide by the quantity, the order gets a note giving eBay's total.
Tests: 26 added in the API (10 mapper cases against the fixture; 16 import: a mixed order allocated with its supplier order exactly once and correct VAT-inclusive totals, webhook and poll in either order and together, ORDER_CONFIRMATION queues one import, unknown SKU to error row then Retry, three attempts then stop, stock gone holds and alerts, availability falls and the push is asked for, no label on order.paid, overseas note, no email contact for the buyer but still for a storefront order, repeat buyer by username, poll watermark / overlap / unpaid / failed run, the switch, gross pricing beside the unchanged maths, the rounding note) and 2 in the admin; existing order, marketplace and email attribution tests pass unchanged; gate on a fresh database: typecheck baseline (6); all eBay tests pass; failures elsewhere are the baseline spend-cap tests, the image-upload seed dependency, and the pricing-row order dependence (pools, interest, preorder, pricing each re-checked alone on a fresh database: all pass); web tests pass (175); 0 skipped
Bug-fix pass: 1 found, 1 fixed with its test: a promotion that did not divide by the quantity left our order a penny above what eBay charged, with nothing to say so; the order now carries a note with eBay's total.
Commit: ff44032


## Section 8 - Tracking upload - DONE 2026-12-07T10:50:49Z
Built: `modules/ebay/fulfilment.service.ts` (parcels per order: `wh` for warehouse lines with the order's courier and tracking, `so:<id>` per supplier order with its own; `pushFulfilment` sends one `createShippingFulfillment` per shipped parcel through `runLogged` with key `ebay:fulfilment:<order>:<parcel>` and a reconcile that reads `getShippingFulfillments`; `fulfilmentStatus`, `requestFulfilmentPush`, `sweepPendingFulfilments`, `runDispatchWatch`), `carriers.ts` (courier map with prefix matching; tracking numbers cleaned to letters and digits as eBay requires). Queue `ebay-fulfilment-push` on `order.dispatched` and the new event `ebay.fulfilment_push_requested` (emitted by the supplier order "mark shipped" route for eBay orders only). Scheduled `ebay-fulfilment-sweep` (hourly :45) and `ebay-dispatch-watch` (08:10 UK). Routes: `GET /ebay/orders/:id` now carries parcels; `POST /ebay/orders/:id/fulfilment` (Send again). Admin: Couriers card on the Connection screen; tracking per parcel with Send again on the order's eBay card.
Decisions taken: the courier map is a channel setting seeded with the couriers in the codebase, and the setting alone decides (a person can remove a default). Unmapped couriers go as `Other`; the Fulfillment API has no carrier-name field, so the name goes in an order note (B-8.1). The shipped date sent is midday on the ship date, or now if that is later. A parcel eBay refused (4xx) raises `ebay_fulfilment_failed` and is not retried automatically; unknown outcomes and server errors make the job retry, reconciling first. The dispatch email already skipped marketplace orders (`DISPATCH_EMAIL_CHANNELS`), so B20 needed only a test. Alerts: `ebay_tracking_missing` per order and parcel, `ebay_dispatch_late` per order (urgent once overdue), resolved when the cause goes.
Tests: `fulfilment.test.ts` (15): one parcel; warehouse plus supplier parcels; drop-ship-only through `shipDropShipOrder`; run twice; retry after apply-then-timeout; unmapped courier; channel map and prefix matching; missing tracking (alert once, note once, then sent and resolved); eBay refusal; switch off; non-eBay order untouched; dispatch email skipped for eBay and sent for a storefront order; late-dispatch alert once with fake timers, resolved on shipping; plus the two bug-fix tests. Web: `ParcelList` and `CourierMapEditor` tests. `emit.test.ts` updated for the second `order.dispatched` handler. Gate: typecheck at the baseline's 6 errors; all eBay tests pass; other failures are the baseline groups, each passing alone on a fresh DB except agent.service's four listed baseline failures. Web: lint clean, 178 tests pass.
Bug-fix pass: (1) a parcel shipped while the channel was paused or the switch was off was never sent afterwards. Fix: the hourly sweep, which skips parcels eBay refused. (2) the shipped date was midday on the ship date, which is in the future for a morning dispatch, and eBay refuses that. Fix: `shippedAt` caps it at now. Each fix had a failing test first.
Commit: c90376b

## Section 9 - Cancellations - DONE 2026-12-07T11:08:37Z
Built: `modules/ebay/cancellation-decision.ts` (the six-row table as a pure function), `cancellation.service.ts` (`eventFromOrder`, `cancelFacts`, `checkCancellation`, `applyEvent` under an advisory lock per order, the actions, `cancelOnEbay`, `queueCancellationCheck`, `runCancellationReminders`, the ORDER_CANCELLATION_ACTIVITY handler, and hooks on the order poll and on import). Event `ebay.cancellation_check_requested` → queue `ebay-cancellation`; scheduled `ebay-cancellation-reminder` (hourly :50). Route `POST /ebay/orders/:id/cancel`. Inbox handlers may now return `held` (kept for later). The fake gained `requestCancellation` and `closeCancellation`, and keeps each order's `cancelStatus` in step with its cancellations. Admin: Cancel on eBay on the order's eBay card, with the seller-rating warning and a reason.
Decisions taken: the check always reads the order from eBay (or uses the poll's copy) rather than trusting the webhook payload, so both routes see the same thing. A request already held for a person is not re-decided: they answer it on eBay, and the completed or declined state that follows is applied. "Declined" is recognised only as a change from an open request (IN_PROGRESS → NONE_REQUESTED). Automatic approval needs both `EBAY_CANCEL_AUTO_APPROVE` (ships false, B9) and the channel's `cancelAutoApprove`. Completed after invoicing but before shipping: credit note, then cancel here too. The credit note copies the invoice lines through the existing `InvoiceService.createCreditNote` (that service does not credit delivery), once per invoice. The label service has no void call, so a bought label is noted on the order and alerted for a person to cancel with the courier. Paused or dry-run approval holds. When the approval's cancellation id is missing, it is looked up with `sellerContractCancellations`. The poll checks imported orders before its paid-only filter, because a cancelled order is usually refunded. Alerts: `ebay_cancellation_held`, `ebay_cancellation_reminder`, `ebay_cancellation_after_dispatch`, `ebay_cancelled_after_invoice`, `ebay_cancelled_goods_moving`, `ebay_cancellation_check_failed`.
Tests: `cancellation-decision.test.ts` (7: each row, each approve row with approval off, repeats); `cancellation.test.ts` (22): approval on cancels and frees stock; approval off holds (env and channel setting); supplier order placed holds; picked holds; completed before shipping cancels pending supplier orders; shipped and invoiced gets one credit note; declined releases; same event three times acts once and stock is released once; webhook and poll at once act once; cancellation before import applied after; HTTP error, unknown outcome, business error and Pause each hold with an alert and no local cancel; released stock reaches eBay on reconcile only; the 24-hour reminder once (fake timers); Cancel on eBay, and its failure; plus three bug-fix tests. Web: CancelOnEbay. Gate: typecheck at the 6 baseline errors; all eBay tests pass; other failures are the baseline groups (OpenRouter spend cap, pricing_rules, image-upload seed) plus `test/email/load.test.ts`, a timing limit (1.23 s against 1 s under full-suite load). Each passes alone on a fresh DB except agent.service's four baseline failures. Non-eBay order tests pass unchanged. Web: 179 tests pass.
Bug-fix pass: (1) a declined request stays in eBay's list for good, so every later check read as "declined" and could lift a newer hold (e.g. a failed Cancel on eBay). Fix: declined only as a change from IN_PROGRESS. (2) one order's failing cancellation check threw out of the order poll, stopping new orders too. Fix: caught, alerted, the poll carries on. (3) the link's cancel state was recorded before the event was applied, so a completed cancellation whose apply failed was never tried again. Fix: recorded after. Each had a failing test first; (3) was confirmed to fail without the fix.
Commit: 9e294a9

## Section 10 - Operations: alerts, digest, activity, connector, documents - DONE 2026-12-07T11:32:14Z
Built: `alert-mail.ts` (`sendPendingAlerts`: one email per unsent open alert through `getSendGrid()`, idempotency key `ebay-alert:<id>`, marked `sent_at`; `renderAlertEmail` with a link to the order or Activity; `ALERT_TITLES`; `runOrderPollWatch`), `activity.service.ts` (`listActivity`, `listAlerts`, `resolveAlertById`, `listingCounts`, `ebaySummary`), `ops.routes.ts` (GET /ebay/alerts, POST /ebay/alerts/:id/resolve, GET /ebay/activity, GET /ebay/activity/operations, GET /ebay/summary), `digest-block.ts` (`ebayDigestBlock`, `ebayDigestLines`; `DigestPayload.ebay`; the agent-digest log carries the lines). Listings: `listListings` with `ourQuantity` (what would be sent now) and `deliveryCost`; GET /ebay/listings (first channel by default); POST /ebay/channels/:id/listings/bulk (sync, list-now, end, set-mode). The nightly check alerts `listing_ended_by_ebay` when an offer is UNPUBLISHED or its listing ENDED / EBAY_ENDED / INACTIVE / NOT_LISTED. Job `ebay-alerts` every 5 minutes. Connector tools in `mcp/tools.ts` and `docs/MCP-CONNECTOR.md`. Admin: Activity screen and tab, Listings columns, ticks and bulk bar, the digest page's eBay card. Docs: `docs/ebay/RUNBOOK.md` (connect, notifications, delivery costs, category, scope, Not ready, listings, orders, alerts and Activity, replay, reconnect, symptoms), CLAUDE.md "eBay integration", `docs/CHANGELOG.md`. `.env.example` checked: every eBay key has a comment.
Decisions taken: one email per alert row, not a batch, so each cause is sent once and its key is stable; an alert resolved before it was sent is not sent. Alert emails go to the address alone (no per-kind routing). The digest stays logged, not emailed, as today (CONTEXT §14); the eBay block is in the payload, the log and the page. "Listings added" counts listings whose first successful publish was in the window (a content change publishes again); "ended" uses `ended_at`. Bulk End also sets Never (the product page's End does the same); Set mode only records and the hourly run applies it. `admin_ebay_status` reads a new one-call summary route, not the Connection route, so one call answers "is eBay all right".
Tests: `ops.test.ts` (15): alert sent once, counted on repeats, sent again after resolving; recipient fallback and no recipient; a failed send retried; email escaping and link; poll watch raised once and resolved, quiet while import is off; listing ended by eBay; drift_found; listing_error after three refusals; the digest block with and without activity, and in the payload; Activity and alert routes; listings' our quantity and delivery cost, bulk sync, bulk end (Never, ended on eBay), set-mode validation; the three connector tools' routes return the documented shape (and the existing docs test ties tools to the document); plus two bug-fix tests. Web `ops-screens.test.tsx` (8): Activity filters, the call table and its detail, the alert list, our quantity and delivery cost, ticks and bulk actions, the digest card quiet, busy and absent. Every SPEC alert has a triggering test: order_import_failed (order-import), ebay_cancellation_held and its reminder (cancellation), ebay_dispatch_late (fulfilment), token_expiring and authorisation_revoked (foundation, notifications), order_poll_stale, drift_found, listing_ended_by_ebay and listing_error (ops); also order_stock_gone (order-import) and ebay_tracking_missing (fulfilment). Gate: typecheck at the 6 baseline errors; all eBay tests pass; other failures are the baseline groups, each passing alone on a fresh DB except agent.service's four baseline failures. Web: 187 tests pass.
Bug-fix pass: (1) cancellation, return and inquiry notifications stored while order import was off were never replayed when it came on: the poll replayed only ORDER_CONFIRMATION. Fix: the poll replays every order topic. (2) one replayed row whose handler threw stopped the replay and the order poll after it. Fix: counted and skipped. (3) turning import on after a long break raised a false "no order poll for 30 minutes" alert before the first poll. Fix: the 30 minutes count from when the watch first saw import on (`orderPollWatchSince`). Failing tests first for (1) and (3); (2) is covered by the replay path.
Commit: 022b75a

## Section 11 - Full verification pass - DONE 2026-12-07T12:31:54Z
Built: `modules/ebay/e2e-flow.ts` (the 13-step flow), `e2e.test.ts`, `scripts/ebay/e2e-fake.ts`, `scripts/ebay/load-test.ts`, `drills.test.ts`, `bugbash.test.ts`, `scripts/ebay/sandbox-smoke.ts`; migration 0065 (three indexes).
Decisions taken: the reconcile makes one bulk call per changed listing, so each sync-log row covers one listing; the runbook's "exactly 50 calls" for 50 changed listings holds (batching across listings is in IDEAS). The e2e flow lives in `src/` so the script and the test share it. Two of the review findings are logged decisions (revocation revokes every account; a live listing that becomes Not ready stays up), so they are left as they are and listed in B-11.2 with the others not fixed.
Tests:
- End to end: `scripts/ebay/e2e-fake.ts` passes all 13 steps on a freshly migrated database (`ebay_e2e`), and so does `e2e.test.ts` in the gate.
- Load (fresh `ebay_load` database, fake eBay, 100,000 products in 10,000 groups plus 5,000 live single SKUs). Seed 48.7 s. Full evaluate 58.1 s before the indexes and 50.8 s after: 100,000 looked at, 10,000 group listings queued. Incremental after 100 changes 0.3 s, looking at exactly the 100 (price changes travel with the stock sync, so none queued a revision). Reconcile over 5,000 live SKUs with 50 changed: 5.9–6.9 s, **50 SKUs sent in exactly 50 calls**. Scans found: free stock per product (`stock_items` by product, a seq scan over 315,000 rows) and "changed since" (`products.updated_at`, `stock_items.updated_at`). Indexes added: `stock_items (product_id, status)`, `stock_items (updated_at)`, `products (updated_at)`. Free stock for 1,000 products went from 44 ms to 6 ms, and "changed since" is now an index scan.
- Drills (each a test, all pass):
  - Ten minutes of 500s from eBay: no watermark advance, then the quantity, the queued listing and the order all go through once.
  - Every notification delivered three times: one row, one import event, one order.
  - A cancellation before its order (cancellation.test.ts).
  - The access token expiring mid-run: refreshed once, the run finishes.
  - A rate-limit window: the pass stops, keeps its marks, makes no call inside the window, and finishes after it.
  - A worker dying half-way through a publish (stale in-progress claims): the restart reads eBay back; no second publish or offer, same listing id.
- Audits (all pass):
  - (a) No eBay address or HTTP call outside `integrations/ebay`. The only eBay address is the site profile's display link base `viewItemUrlBase`; there is no `fetch` in `modules/ebay`.
  - (b) No Trading API, Platform Notifications or Post-Order API; the search hits were false positives (`getItemAspectsForCategory`, a comment).
  - (c) No site literals: the no-site-literals test passes.
  - (d) No `production` or `live` in any default, fixture or env file: `EBAY_ENV=sandbox`, `EBAY_LISTING_MODE` is empty, and the schema defaults to sandbox and unset.
  - (e) Fixtures and logs: every address is `@example.com`; no tokens; the fake's phone number is in Ofcom's drama range; sync-log excerpts are redacted (tested).
  - (f) Every `setHandler` in the eBay handlers is in the registry or the schedule, and every `EBAY_*` key in `env.ts` is in `.env.example`.
  - (g) Every call that changes something on eBay sits inside `runLogged` and behind the guard. Reads (taxonomy, policy lists, public key, order reads) are not logged by design, and order reads are guarded.
- Regression: the full D6 sequence plus apps/web.
  - Typecheck is at the baseline's 6 errors.
  - The best run had 10 failures, all in the section 0 baseline list (12), with 0 skipped. Others vary with file order, but every non-eBay failure passes alone on a fresh database, except agent.service (baseline) and image-upload (needs another file's seed, B-4.1).
  - No baseline-passing test now fails or is skipped. Web: lint clean, 187 tests pass. All 20 eBay test files pass (331+ tests).
- Bug bash: three independent reviews of the branch (client and notifications; listing; stock, orders, tracking and cancellations), then my own fixes, each test first.
Bug-fix pass: 16 bugs fixed, one commit each, plus one test-isolation fix (7dcf6e1).
- (1) 2c968bb: an eBay sale left our record of eBay's quantity too high (drop-ship SKUs drifted down until the nightly check).
- (2) e7aa7da: my first fix for (1) could leave eBay showing more than we have when our push landed between sale and import (found by the outage drill); the quantity is now unknown, and unknown is always sent.
- (3) 696f612: a wrong-shaped 2xx reply to a change was logged as failed and resent blind.
- (4) 9fea748: dry-run overwrote unknown-outcome rows.
- (5) 6c41642: a re-raised alert kept its lower severity.
- (6) 87068fd: a reply lost after a 2xx was a plain error.
- (7) 8cca77f: a notification could be handled twice at once (now claimed).
- (8) 8f4c936: content changed back to an earlier version was skipped.
- (9) d697cca: ending a listing whose publish had an unknown outcome left it live on eBay.
- (10) c7a8bf6: the channel's snapshot age was never applied to drop-ship rules.
- (11) b4ac028: bulk List now checked the rules.
- (12) 3f5f0ec: a cancelled order held part-allocated kept its units.
- (13) 8fd2507: a stock mark made during a push pass was wiped.
- (14) 14ecf9e: the nightly check's correction could undo a sale made while it ran.
- (15) 710623c: a rate-limited parcel was treated as refused and never resent.
- (16) 434e40d: the alert wording for a shipped order with no invoice.
- In uncommitted code, the e2e flow leaked an order that broke the storefront seed test; fixed before commit.
- Findings left open, each with what Roger needs to do: BLOCKERS B-11.2. No `BLOCKED` skips existed from earlier sections. Sandbox smoke: written, not run (no credentials), B-11.1.
Commit: e0c31d5

## Section 12 - Handover - DONE 2026-12-07T12:32:20Z
Built: `docs/ebay/HANDOVER.md`, in the runbook's order:
1. What was built, with a table of every section: commit, tests and bugs fixed.
2. The decisions taken outside Part B, consolidated from every section.
3. Blockers B-0.1 to B-11.2, each with its action.
4. The SPEC open questions answered by a default, with the default and where to change it.
5. The eBay-side checklist, including policies and International Shipping.
6. The sandbox checklist.
7. The production pilot checklist: merge, tag and deploy together; dry-run a day; ten products on Always; switches on; seven days; widen one category at a time.
8. What to watch in the first month.
9. How to stop it: Pause and each switch, and what each leaves running.
10. Ten connector requests.
Decisions taken: none beyond those listed in the handover.
Tests: documentation only. The branch's last gate run is section 11's.
Bug-fix pass: 0 found, 0 fixed (every route, command and screen label the handover names was checked against the code).
Commit: 88513b3

All sections 0 to 12 are DONE. Per decision B31 the branch has been pushed after every section. No pull request, merge, tag or deploy was made.
