# eBay integration — handover

For Roger. This takes the eBay integration from a tested branch (`feat/ebay-integration`) to a live UK listing, safely. How to run it day to day is in `RUNBOOK.md`; what it does and why is in `SPEC.md`; how it was built, section by section, is in `BUILD_LOG.md`.

## 1. What was built

The `ebay-uk` channel becomes a two-way connection with eBay, built inside SMMTA-NEXT on the shared product, stock and order model. In order:

- **Connection.** The seller connects once through eBay's sign-in page. The refresh token is stored encrypted, and access tokens are refreshed automatically.
- **Notifications.** A signature-checked webhook stores every eBay event once, before anything acts on it, and events can be replayed.
- **Categories and postage.** Our categories are mapped to eBay's, with item specifics and sizes. Delivery costs become eBay postage policies.
- **Listings.** Scope entries and listing rules decide what is listed. Readiness checks hold back what cannot be listed. Single products and size/colour variation listings are published through the Inventory API.
- **Stock and price.** Falls reach eBay within the minute; rises and every other difference go on the hourly reconcile, and a nightly check reads eBay back.
- **Orders.** They arrive by webhook and by a 5-minute poll, exactly once, VAT-inclusive, allocated, with supplier orders raised for drop-ship lines.
- **Tracking.** It goes back to eBay one entry per parcel, supplier parcels included.
- **Cancellations.** They follow a decision table that holds an order for a person whenever goods may be moving or eBay's answer is unclear.
- **Running it.** Alerts are emailed once per cause. There is an Activity screen, an eBay block in the digest, and three connector tools.

Every switch ships **off**. Every call that changes something on eBay is keyed in a sync log, so a retry never repeats a change. Nothing reaches real eBay until a person sets the keys and switches.

| Section | Title | Commit | Tests added | Bugs fixed |
| --- | --- | --- | --- | --- |
| 0 | Discovery, baseline and reference | acae52b | – | 0 |
| 1 | Client, connection, sync log and site profile | 1356fca | client, token, sync log, guard, site profile | 2 |
| 2 | Notification endpoint and inbox | 0229541 | 18 API, 2 admin | 2 |
| 3 | Category mapping and delivery costs | 96db192 | mapping, delivery costs, policies, locations | 1 |
| 4 | Listing scope, rules and single listings | 85b8243 | scope, rules, readiness, engine, publish | 3 |
| 5 | Variation listings | 4680519 | group engine, splits, moves | 2 |
| 6 | Stock and price sync | f9d78c3 | quantity, push, reconcile, drift, limits | 3 |
| 7 | Order import | ff44032 | import, poll, errors, VAT, supplier orders | 1 |
| 8 | Tracking upload | c90376b | 15 API, 2 admin | 2 |
| 9 | Cancellations | 9e294a9 | 29 API, 1 admin | 3 |
| 10 | Alerts, activity and documents | 022b75a | 15 API, 8 admin | 3 |
| 11 | Full verification pass | e0c31d5 (+ 16 fix commits) | e2e (13 steps), 5 drills, 15 bug-bash tests, load test | 16 |
| 12 | Handover | (this document) | – | – |

## 2. Decisions taken outside Part B

Consolidated from every section's "Decisions taken" in `BUILD_LOG.md`.

**Configuration and safety**
- The eBay switches use a strict parser: an unrecognised value stops the API from starting, rather than falling back to a default.
- Pause is per channel (`channels.config.paused`) and immediate. It refuses every outbound change, but order import carries on. Channel settings (caps, buffers, policies, courier map, margin floor, automatic approval) live in `channels.config.settings` and can be edited without a deploy.
- Guard kinds: listing **and set-up** calls (postage policies, locations) follow `EBAY_LISTING_MODE`. Nothing changes the seller account while listing is off, and dry-run records instead of sending. Notification set-up has no switch of its own but stops on Pause.
- Repeatable calls (GET, PUT, DELETE, withdraw, bulk quantity) are retried on 5xx or timeout. Any other POST is treated as an unknown outcome and read back from eBay before anything is sent again.
- The access token is cached, encrypted, in `channel_accounts`, so the API and worker share it. Every refresh is written to the sync log.
- Two tables beyond SPEC: `ebay_oauth_states` (single-use consent state) and `ebay_alerts`. The consent callback is public at `/api/ebay/oauth/callback`, protected by an HMAC-signed, single-use, 15-minute state.

**Notifications**
- Only order topics wait while order import is off. Revocation and account deletion are always processed. A revocation naming no account we know revokes every connected account, the safe side.
- Account deletion is registered in the developer portal, not through the Notification API. A deletion notice for a buyer we have never seen is stored and nothing else is kept.
- A held cancellation, return or inquiry event is replayed by the order poll once import is on. A cancellation that arrives before its order is replayed when the order is imported.

**Categories, postage and locations**
- A weight band's cost must be above zero; free postage would need a decision (IDEAS). Drop-ship policies charge nothing for additional units. Policy names end with the row's id, so they never clash.
- Location keys are `wh-…` / `sup-…`. A warehouse or supplier with no postcode or town is skipped with the reason shown. `products.weight` is read as kilograms.
- Changing a category's eBay category forgets its cached specifics and size map. A size counts as mapped only by the size map or an exact match with eBay's values.

**Listings**
- Product-level listing mode, cap and buffer live in a new `product_listing_settings` table, **not** on `product_channels`, because a `product_channels` row for eBay would take the product off every storefront.
- Default rules are seeded by the bootstrap script, so later edits are never overwritten.
- Hysteresis covers stock thresholds and snapshot age. Price, scope and mode still end a live listing. A rule passes **above** its minimum free stock.
- "List now" skips the rules but not scope, Never, stock or readiness. "End" also sets Never, as does the bulk End on the Listings screen.
- A live listing that becomes Not ready stays live with the reasons shown. A listing in Error is retried only on a content change or List now.
- The incremental pass watches changed products, out-of-stock and queued listings. A change to scope, rules, a category map or a delivery cost makes the pass a full one, and the full pass also runs at 02:00 site time.
- Listing content is hashed without quantity and price, which travel with the stock sync, so a price or stock change is never a listing revision.
- Relative image paths are made absolute against `ADMIN_BASE_URL` (B-4.2). Listing links use the site profile's `viewItemUrlBase`.
- Variation listings: a group is listed as one listing when at least one member meets the rules and at least two are eligible. A group with no axes is always listed as singles. Members already listed singly keep the group as singles; converting them is left to a person.
- Groups over 250 variations are split by colour. A mixed group's postage follows the slowest, then dearest, source. Variations are ordered by colour, then size.

**Stock**
- Only paths that lower free stock emit `stock.level_changed`, and only for products with a live eBay item. Rises travel with the hourly reconcile.
- Push passes, reconciles and drift corrections for one channel share one lock. Each variation counts as one revision against the soft limit.
- After an eBay sale, our record of eBay's quantity is set to unknown, so the next push always sends our figure. Unknown is always sent, by the immediate push as well as the reconcile.
- The drift report is kept in `channels.config.driftReport`, with one alert per channel per day.
- B30: an anonymised buyer loses name and email; orders are kept for the tax records.

**Orders**
- Orders are stored VAT-inclusive through a new opt-in `grossPricing` option on `OrderService.create`; other imports are unchanged (B-7.2).
- A line no source can cover does not stop the import: the order is created, held and alerted.
- Warehouse lines are allocated from the default warehouse first. The order goes to Allocated only when every warehouse line is covered.
- Orders already cancelled, or not yet paid, are not imported. The poll's watermark advances only after a clean read.
- Imports are serialised per eBay order id; the unique link row is the final guard. Unit prices are stored to the penny, with a note when a promotion leaves a penny difference.

**Tracking**
- The courier map is a channel setting seeded with our couriers; the setting alone decides. An unmapped courier goes as `Other`, with the name in an order note (B-8.1).
- The shipped date is midday on the ship date, or now if that is later. A parcel eBay refused is alerted and not resent automatically. Parcels shipped while paused are sent by the hourly sweep.

**Cancellations**
- The check always reads the order from eBay rather than trusting a webhook. A request already held is left for a person. "Declined" is recognised only as a change from an open request.
- Automatic approval needs both `EBAY_CANCEL_AUTO_APPROVE` and the channel's `cancelAutoApprove`. Paused or dry-run approval holds.
- Cancelled after invoicing but before shipping: a credit note (invoice lines only; the existing service does not credit delivery), then cancel. A bought label is noted for a person to cancel with the courier.

**Running it**
- One email per alert, sent once; an alert resolved before it was sent is not sent. The digest stays logged, not emailed, as it is today, and its eBay block is in the payload and on the Digest page.
- "Listings added" counts first publications only. `admin_ebay_status` reads a one-call summary route.

**Verification (section 11)**
- The reconcile makes one bulk call per changed listing, so the sync log stays per listing. The runbook's "exactly 50 calls" for 50 changed listings holds. Batching across listings is in IDEAS.
- Three additive indexes were added on shared tables, found by the load test (see section 11 in `BUILD_LOG.md`).

## 3. Blockers

From `BLOCKERS.md`, each with what you need to do.

| Id | What | What you need to do |
| --- | --- | --- |
| B-0.1 | The test baseline was red before any change (classifier type errors; OpenRouter spend-cap failures that depend on file order). | Fix or quarantine those tests on `main`, so `npm run gate` can be green. |
| B-0.2 | The Cancellation API has no sandbox, and its GraphQL host is not stated in the downloaded documents. | Confirm the host; expect to try cancellations only in production during the pilot, with automatic approval off. |
| B-1.1 | The postage service code (`UK_OtherCourier`), the "no offers" error id and the rate-limit reset header are unconfirmed. | During the sandbox check, confirm the service code against eBay's list (Connection screen); the smoke script checks the rest. |
| B-4.1 | Existing tests share one `pricing_rules` row and the spend log, so they depend on file order. | Make those tests own their rows, on `main`. |
| B-4.2 | Uploaded images are sent as `https://admin.cleverdeals.net/uploads/…`. | Check that address opens without signing in, or change `publicImageBase()`. |
| B-7.1 | VAT: zero-rated categories are empty; orders where eBay collected the tax are stored outside scope. | Fill `zeroRatedCategoryIds` and confirm both rules with the accountant. |
| B-7.2 | Amazon, Etsy and Shopify imports add VAT on top of VAT-inclusive prices (found, not changed). | Decide whether they should use `grossPricing` too. |
| B-8.1 | eBay carrier codes and the "Other" value are unconfirmed. | Compare the courier map with GeteBayDetails for EBAY_GB, and correct it on the Connection screen. |
| B-11.1 | No eBay credentials, so the sandbox smoke test has not run. | Create sandbox keys and a sandbox seller, then run `scripts/ebay/sandbox-smoke.ts` (command in `BLOCKERS.md`). |
| B-11.2 | Review findings not fixed: revocation revokes every account; subscriptions are not checked against a changed webhook address; a live listing that becomes Not ready stays up; group end after an unknown publish; products moving groups; split parts over 250; duplicate SKUs differing only by spaces; parent and subcategory scope; dropped variants not shown in Not ready; the poll watermark passing failed imports; second-site polling; a half-imported order after a failure. | Read each line in `BLOCKERS.md` B-11.2. Most need a decision or a habit (press Check now after moving a product between groups); two need work before a second account or site is added. |

## 4. Still for you to decide

The SPEC's open questions that were answered only with a default:

| Question | Default applied | Where to change it |
| --- | --- | --- |
| Webhook address | `https://admin.cleverdeals.net/api/webhooks/ebay` (also served at `/api/v1/webhooks/ebay`) | `EBAY_WEBHOOK_PUBLIC_URL`, then Set up notifications again |
| Returns policy and warehouse dispatch time | Policies are chosen from the seller's own in Seller Hub; warehouse dispatch 1 day; supplier dispatch from each supplier's SLA | Connection screen (policies); channel setting `warehouseHandlingDays` |
| Does "under £50" apply to both rules? | Yes, both default rules, on the VAT-inclusive eBay price | Scope and rules screen |
| eBay price policy | Same as the shops (base price, or the channel price in `product_channels`) | Per-product channel prices; a channel-wide markup would be new work (SPEC improvement 1) |
| The seller account | Assumed a business account with business policies; existing live listings are **not** adopted | Seller Hub; adoption would be new work |
| VAT rate per product | Standard rate unless the product's category is in `zeroRatedCategoryIds` | Channel setting `zeroRatedCategoryIds` |
| Overseas buyers at launch | Left as eBay has it (International Shipping on if eBay enrolled the account); overseas orders are marked and noted | Seller Hub → International shipping |
| Automatic cancellation approval | Off (`EBAY_CANCEL_AUTO_APPROVE=false`) | The env switch, and per channel `cancelAutoApprove` |

## 5. On eBay's side

- [ ] Sandbox and production keysets at developer.ebay.com, with a redirect URL (RuName) whose accept URL is `https://admin.cleverdeals.net/api/ebay/oauth/callback`
- [ ] Account-deletion notifications registered against the production keyset, with the webhook URL and `EBAY_VERIFICATION_TOKEN`
- [ ] The seller account is a business account, opted in to business policies
- [ ] Out-of-stock control switched on, so a listing at zero stays alive and keeps its sales history
- [ ] Payment and returns policies created (postage policies are made by the integration), then chosen on the Connection screen
- [ ] Selling limits checked; a new account has monthly caps on listings and value
- [ ] Sandbox seller and buyer test users created
- [ ] Decide whether International Shipping stays on

## 6. Sandbox check

- [ ] Put the sandbox keyset in `apps/api/.env` (`EBAY_ENV=sandbox`, `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET`, `EBAY_RU_NAME`), plus `EBAY_VERIFICATION_TOKEN` and `EBAY_WEBHOOK_PUBLIC_URL`; restart the API and the worker
- [ ] Run `bootstrap-ebay-channel`, then **Connect to eBay** from Integrations → eBay with the sandbox seller
- [ ] Press **Set up notifications**
- [ ] Run the sandbox smoke script (B-11.1) and compare its reply shapes with the `// UNVERIFIED` types
- [ ] Enter a delivery cost, map one category, include one product, set `EBAY_LISTING_MODE=live` and publish it
- [ ] Buy it with the sandbox buyer: check the order is imported and allocated, ship it and check tracking on eBay, then buy again and cancel as the buyer (cancellations cannot be approved in the sandbox, B-0.2: expect a hold)

## 7. Production pilot

- [ ] Merge the branch; tag and deploy together, as `CLAUDE.md` requires; run the migrations (`npm run db:migrate -w @smmta/api`); run `npx tsx apps/api/scripts/ebay/bootstrap-ebay-channel.ts`
- [ ] Set the production keys with `EBAY_ENV=production`; restart; **Connect to eBay**; **Set up notifications**
- [ ] Enter delivery costs and push them; map the categories of the pilot products; create stock locations
- [ ] Set `EBAY_LISTING_MODE=dry-run` for a day and read the Activity screen: every call it would have made is there
- [ ] Include ten products in scope by hand, with mode **Always** and the rules left off. Set `EBAY_LISTING_MODE=live`
- [ ] Turn on `EBAY_STOCK_PUSH_ENABLED`, `EBAY_ORDER_IMPORT_ENABLED` and `EBAY_FULFILMENT_PUSH_ENABLED`
- [ ] Run for seven days. The pilot passes with no oversell, no missed order and no unexplained drift
- [ ] Then widen scope one category at a time; turn on automatic cancellation approval only once comfortable

## 8. What to watch in the first month

- **Order errors** (Integrations → eBay → Order errors): usually an unknown SKU. Each needs a retry or a note.
- **The nightly drift report** (Activity, and the digest): any difference means something changed stock without telling us. Find the path.
- **Late-dispatch alerts**: eBay's late-shipment rate decides the seller level.
- **The revision counter on large listings**: above 200 revisions in a day, only decreases are sent (`revisionSoftLimit`). Big variation listings get there first.
- **eBay's seller level** in Seller Hub: late shipments, cancellations for out of stock, and tracking uploaded on time.

## 9. How to stop it

| Control | What it stops | What keeps running |
| --- | --- | --- |
| **Pause everything** (Connection screen, per channel, instant) | Every change on eBay: listings, stock, tracking, cancellations, notification set-up | Order import (webhook and poll); everything inside SMMTA-NEXT. Held work goes out after Resume (tracking by the hourly sweep, quantities by the reconcile) |
| `EBAY_LISTING_MODE` empty | New listings, revisions, ends, postage policies and locations | Stock push, orders, tracking |
| `EBAY_LISTING_MODE=dry-run` | Listing calls are recorded in the sync log but not sent | As above |
| `EBAY_STOCK_PUSH_ENABLED=false` | Quantity and price updates, and the nightly check's corrections | Listings, orders, tracking |
| `EBAY_ORDER_IMPORT_ENABLED=false` | Order import and the poll; order events are stored, not processed | Listings, stock, tracking for orders already imported |
| `EBAY_FULFILMENT_PUSH_ENABLED=false` | Tracking upload (parcels go out by the hourly sweep once it is back on) | Everything else |
| `EBAY_CANCEL_AUTO_APPROVE=false` | Automatic approval: every request is held | Completed and declined cancellations are still applied |
| Removing `EBAY_CLIENT_ID` | Every call: the fake eBay is used instead | Nothing reaches eBay |

The env switches take effect when the API and worker restart.

## 10. How to operate from Claude

With the CleverDeals connector in claude.ai (Settings → Claude connector):

1. "Is eBay all right? Anything waiting for me?" → `admin_ebay_status`
2. "Which eBay listings have problems?" → `admin_ebay_listings {"status": "error,not_ready"}`
3. "Why isn't the Gildan heavy hoodie on eBay?" → `admin_ebay_listings {"q": "Gildan heavy"}`, then `admin_get {"path": "/ebay/channels/<id>/products/<productId>"}`
4. "Did any eBay orders fail to come in today?" → `admin_ebay_order_errors`
5. "I've added that SKU to the listing; retry the order" → `admin_request {"method": "POST", "path": "/ebay/order-errors/<id>/retry"}`
6. "Pause eBay now" → `admin_request {"method": "POST", "path": "/ebay/channels/<id>/pause"}`
7. "What did last night's eBay check find?" → `admin_get {"path": "/ebay/channels/<id>/drift"}`
8. "Show me eBay calls that failed in the last day" → `admin_get {"path": "/ebay/activity", "query": {"status": "problems"}}`
9. "Send the tracking for order SO-1234 to eBay again" → `admin_list_orders {"search": "SO-1234"}`, then `admin_request {"method": "POST", "path": "/ebay/orders/<orderId>/fulfilment"}`
10. "End these three listings and never list them again" → `admin_request {"method": "POST", "path": "/ebay/channels/<id>/listings/bulk", "body": {"action": "end", "listingIds": ["…"]}}`
