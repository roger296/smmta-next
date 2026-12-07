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

