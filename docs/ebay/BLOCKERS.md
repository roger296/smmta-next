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

