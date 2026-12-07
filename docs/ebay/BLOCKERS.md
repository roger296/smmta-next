# eBay integration — blockers

One entry per item the unattended build could not resolve: id, section, what was attempted, what was done instead, and what Roger needs to do.

## B-0.1 Baseline is red before any change (section 0)
- **Attempted:** `npm run gate` on the untouched branch.
- **Found:** `@smmta/api` typecheck has 6 errors in `src/modules/agent/classifier.service.test.ts`, and 6 to 12 tests fail depending on file order, all from the shared OpenRouter daily spend cap (listed in CONTEXT.md, Baseline). These pre-date the eBay work.
- **Done instead:** each section runs the gate's three workspaces with `--continue` and compares against the baseline list. The list must not grow.
- **Roger:** fix or quarantine those tests on `main` separately, so `npm run gate` can be green again.

## B-0.2 Cancellation API has no sandbox (section 0)
- **Found:** eBay's reference marks every Cancellation API operation `sandboxEnabled: false`, and the GraphQL host is not stated in the downloaded documents.
- **Done instead:** the client targets `graphql.ebay.com` / `graphql.sandbox.ebay.com` (marked `// UNVERIFIED`). Decision B26 applies: any schema or transport error on approve, decline or create holds the order and alerts.
- **Roger:** confirm the GraphQL host, and expect to test cancellations only in production during the pilot (with `EBAY_CANCEL_AUTO_APPROVE=false`).

## B-1.1 Postage service code and a few eBay details not confirmed (section 1)
- **Attempted:** finding eBay's domestic shipping service codes, the "no offers for this SKU" error id, and the 429 reset header in the downloaded OpenAPI documents.
- **Done instead:** the site profile defaults the service code to `UK_OtherCourier`, editable per channel (`settings.shippingServiceCode`); the client can list the valid codes from the Metadata API (`getShippingServices`). `getOffers` treats error 25713 as "no offers", and the rate-limit reset is read from `Retry-After`, else a 60-second pause. Each is marked `// UNVERIFIED`.
- **Roger:** during the sandbox check, open Integrations → eBay and confirm the service code against eBay's list for the site; the sandbox smoke script (section 11) checks the rest.

## B-4.1 Existing tests depend on file order (section 4)
- **Found:** with the eBay test files added, Vitest's file order changed and existing tests in pricing, preorder, pools and interest failed. Each passes alone on a fresh database. Cause: seven test files insert the company's single `pricing_rules` row with `onConflictDoNothing` and never delete it, so the first file to run decides everyone's bands. The OpenRouter spend cap, 7-day email counts and the outbox behave the same way.
- **Also:** `image-upload.routes.test.ts` needs products seeded by `product.routes.test.ts`; on a fresh database it fails alone, and passes once that file has run.
- **Done instead:** the gate rule in CONTEXT.md (Baseline): every eBay test must pass in the full run, and every other failure must be in the baseline or pass alone on a fresh database (or, for the image upload test, after its seed). No existing test was changed.
- **Roger:** make those tests set up and remove their own `pricing_rules` row (or use their own company id), and reset the spend log in `agent.service.test.ts`, on `main`.

## B-4.2 Are uploaded images public on the admin host? (section 4)
- **Assumed:** a product image stored as a relative `/uploads/...` path is sent to eBay as `ADMIN_BASE_URL` + path (`https://admin.cleverdeals.net/uploads/...`). Absolute `https://` addresses are sent as they are; `http://` addresses are dropped (Not ready if none is left).
- **Roger:** check that `https://admin.cleverdeals.net/uploads/<file>` is reachable without signing in. If uploads are served from another host, change `publicImageBase()` in `apps/api/src/modules/ebay/listing-context.ts`.

## B-7.1 VAT on eBay orders: zero-rated products and tax eBay collects (section 7)
- **Decision B10 applied:** each line's VAT is the site's standard rate unless the product's category (or its parent) is in the channel setting `zeroRatedCategoryIds`, which is empty. Delivery VAT is the standard rate unless every line is zero-rated.
- **Assumed:** when eBay collects and remits the tax itself (`ebayCollectAndRemitTax`), the order is stored with VAT treatment `OUTSIDE_SCOPE`, zero-rate lines and an order note.
- **Roger:** fill `zeroRatedCategoryIds` (PATCH /api/v1/ebay/channels/:id/settings, e.g. children's clothing categories), and confirm both rules with the accountant.

## B-7.2 Existing marketplace imports add VAT twice (found in section 7, not changed)
- **Found:** `OrderService.create` always adds tax on top of the price, but the Amazon, Etsy and Shopify connectors pass VAT-inclusive prices (`taxInclusive: true`), so their orders are overcharged by the VAT on paper.
- **Done instead:** eBay orders use a new opt-in "gross pricing" option on `OrderService.create` (the storefront's convention). The other imports are unchanged, as runbook D4 requires.
- **Roger:** decide whether those connectors should pass the same option.


## B-8.1 eBay carrier codes and the "Other" carrier not confirmed (section 8)
- **Found:** the Fulfillment API takes `shippingCarrierCode` from the Trading API's ShippingCarrierCodeType (GeteBayDetails, ShippingCarrierDetails), which is not among the downloaded references. Its create request has no field for a carrier's name.
- **Done instead:** the courier map (Connection screen → Couriers; channel setting `carrierMap`) is seeded with Royal Mail → `RoyalMail`, Parcelforce → `Parcelforce`, DPD / DPD UK → `DPD`, Evri / Hermes → `Hermes`, DHL, UPS, Yodel, FedEx. An unmapped courier is sent as `Other` and the courier's name goes in an order note, not to eBay. Marked UNVERIFIED in `apps/api/src/modules/ebay/carriers.ts`.
- **Roger:** during the sandbox check, compare the map with GeteBayDetails for EBAY_GB (in particular whether Evri has its own code now) and correct it on the Connection screen.
