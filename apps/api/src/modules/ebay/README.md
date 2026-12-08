# eBay integration (`modules/ebay`)

The business logic of the eBay integration: site profile, guard, sync log,
listing scope and rules, readiness checks, the listing publisher, stock and
price sync, order import, tracking upload, cancellations, delivery costs and
the admin routes under `/api/v1/ebay`. Every eBay call goes through the client
in `src/integrations/ebay/`.

Specification: `docs/ebay/SPEC.md`. Build runbook: `docs/ebay/EBAY_BUILD_PROMPTS.md`.
