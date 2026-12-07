# eBay client (`integrations/ebay`)

The eBay API client: OAuth and token refresh, the REST and GraphQL transports,
one file per eBay API, typed replies, and the in-memory fake used by tests.
Nothing here knows about products or orders; the business logic lives in
`src/modules/ebay/`.

Specification: `docs/ebay/SPEC.md`. eBay's own API definitions, which the
types are copied from: `docs/ebay/reference/`.
