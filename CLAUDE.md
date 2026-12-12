# CLAUDE.md — smmta-next

Persistent context for Claude Code working in this repo. Loaded automatically every session. Keep this up to date when conventions change; this is the single source of truth for "how we work in this codebase."

---

## Project mission

**smmta-next is an open-source stock control, order management, and product management platform with a customer-facing web store module, designed to plug into a wider ecosystem of small-business operations tools.**

The intended audience is small to mid-sized retail and ecommerce operators who want to self-host an end-to-end stack — inventory, purchasing, multi-channel orders, and a storefront — without locking themselves into Shopify / Lightspeed / NetSuite. The system is deliberately built to be:

- **Single-tenant per deployment.** Each business that adopts smmta-next clones the repo and runs their own instance on their own VPS (or container host of choice), sized for their own load. One deployment = one business. There is no shared-DB SaaS story — keeping it single-tenant lets self-hosters tune their own infrastructure, own their own data, and lets us avoid the testing / isolation burden of cross-tenant row-level security. The `companyId` column stays in the schema as a single-default-value placeholder so the door is open for future change, but no code enforces cross-tenant isolation.
- **Multi-channel and multi-storefront within a single deployment.** A single business may sell through several routes: their own branded storefront(s) (`apps/store` re-skinned per brand), plus marketplaces (Amazon, eBay, Etsy, Shopify — connectors already exist in `apps/api/src/integrations/marketplace/`). All of those flow into one shared product / stock / order model. Orders carry a `sourceChannel` so you always know where a sale came from, and stock reservations are unified across channels so the business can't oversell a SKU on Amazon while it's also being added to the storefront cart.
- **Reusable storefront template.** `apps/store` (Filament Store) is the first concrete deployment but is intended to be re-skinned and re-deployed for other brands the same business runs. Brand-specific look-and-feel is contained to `apps/store/app/globals.css` (palette tokens) + `apps/store/lib/fonts.ts` + homepage / hero copy / footer / asset paths in `apps/store/public/`. A second storefront for the same business should be a config + theme diff, not an architecture diff.
- **Open source.** The repo is public at https://github.com/roger296/smmta-next. Decisions favour open standards and self-hostability over proprietary cloud dependencies. (No LICENSE file yet — TODO; intent is a permissive licence so commercial reuse is unencumbered.)

When weighing implementation choices, prefer the option that holds up across multiple storefronts / sales channels (within one business) over the option that's fastest just for Filament Store in isolation. Don't, however, reintroduce cross-tenant complexity — the multi-tenant abstraction is explicitly out of scope.

---

## Deployment model

A self-hoster's install story is the simple path: `sudo bash infra/install.sh`. The script (Ubuntu 22.04+/Debian 12+) installs Docker + nginx + certbot + Node 22 (NVM), clones the repo to `/home/smmta/smmta-next`, generates secrets (JWT, DB password, store cookie, COMPANY_ID), brings Postgres up in Docker, runs drizzle migrations, creates the singleton company, the first admin user, and the storefront API key, installs systemd units, configures nginx, and issues TLS certs. Re-runs are idempotent (prompts before overwriting `.env` files; `SMMTA_FORCE=1` to skip).

Manual / piecemeal install (kept as the long-form path):

1. Clone the repo: `git clone https://github.com/roger296/smmta-next`
2. Configure environment files for their business (`apps/api/.env`, `apps/store/.env`, plus any `apps/store-<other-brand>/.env` if running multiple storefronts).
3. `docker compose up -d` to bring up Postgres (the canonical pattern; the VPS today runs Postgres in a Docker container).
4. Run drizzle migrations: `npm run db:migrate -w @smmta/api` (and per-storefront migrations for `smmta_store` etc.).
5. Boot the API and storefront(s) under systemd (templates in `infra/systemd/`).
6. Issue a Let's Encrypt cert per public hostname (storefront, admin SPA).

The Filament Store production deploy on `striped-acrobats.metalseed.io` is the working reference for this story — see the **VPS deployment** section below for the concrete commands and the conventions that deviate from the older deploy guide.

---

## Ecosystem context

smmta-next sits alongside other small-business apps designed to share data and patterns. The first concrete integration is **Luca's General Ledger** (Lucas / Luca):

- **Luca's General Ledger** is an external AI-CFO / GL system that handles double-entry bookkeeping, VAT returns, bank reconciliation, and financial reporting. smmta-next posts financial events to Luca via REST: invoices when orders are confirmed, GRNs when stock is received, stock adjustments when inventory is corrected, and so on.
- The Luca integration lives in **`apps/api/src/integrations/luca/`** (`luca-client.ts`, `luca-gl.service.ts`, `luca-account-map.ts`, `luca-tax-map.ts`, `luca-types.ts`).
- Every posting is recorded in the local **`gl_posting_log`** table for idempotency, retry, and reconciliation — so a Luca outage never loses a posting and a re-attempt never double-posts. Idempotency keys are deterministic per `(entityType, entityId)` pair.

Future ecosystem integrations are expected to follow the same shape: an outbound client in `apps/api/src/integrations/<vendor>/`, a per-vendor audit table for idempotency / retry, and account/tax mappers per company. **When adding a new external integration, mirror the Luca pattern** — the existing code is the de facto reference architecture.

### Suppliers / Drop-shipping

- Schema lives on the existing `suppliers` table (extended with `slug`, `connectorKind`, `apiBaseUrl`, `apiKeyEnc`, `apiAuthScheme`, `isDropshipActive`, `pollIntervalMinutes`, dispatch SLA, `lastError`, `consecutiveFailures`, `showSupplierNameToCustomers`) plus three new tables: `supplier_products` (per-product mapping with cached stock+price snapshot), `supplier_orders` (audit + idempotency for outbound order placements), `supplier_poll_log` (worker observability).
- The `SupplierConnector` interface is at `apps/api/src/integrations/suppliers/types.ts`. Each supplier vendor is a separate class implementing the interface. Currently integrated: `UneekConnector` (Bearer / Basic auth, full-catalogue endpoint), `RalawiseConnector` (login → bearer JWT with 20-minute TTL, three-level inventory endpoint, no order-status / cancel API). `connectorKind` on the row picks which class the registry instantiates.
- **Delivery is charged per parcel** (`apps/api/src/modules/storefront/delivery.ts`): each supplier's items make one parcel charged at `suppliers.delivery_charge_gbp` (or the storefront's `STORE_DEFAULT_SHIPPING_GBP` when unset), warehouse items one parcel at the standard rate. The Clothes Shop sends its standard rate with the reservation; the reservation stores the quote in `metadata.delivery`, and `commitOrder` uses that total over the storefront's `deliveryCharge`. `POST /storefront/delivery-quote` gives the same quote before checkout. The Filament Store sends no rate, so it keeps its flat charge.
- API keys are encrypted at rest via AES-256-GCM (`apps/api/src/shared/crypto/encrypt.ts`). Key is derived from `ENCRYPTION_KEY` env, falling back to `JWT_SECRET` if unset. Format: `<iv-hex>:<authTag-hex>:<ciphertext-hex>`. Decrypt happens at the service boundary so connectors only ever see plaintext. Multi-field credentials (Ralawise needs `{user, password}`) are stored as a JSON blob inside the same envelope — see `RALAWISE_API_NOTES.md` for the convention.
- Ralawise has notable quirks worth knowing about for anyone touching the connector layer: 20-minute JWT TTL (proactive refresh + 401-retry baked into the connector), 10 requests/60s rate limit, and `orderReference: "APITEST"` for non-fulfilment test orders (the connector does NOT auto-inject this; production correctness wins — tests pass APITEST explicitly).
- To add a new supplier connector: extend `supplier_connector_kind` enum (and write a drizzle migration), add a `<vendor>.connector.ts` file implementing `SupplierConnector`, wire the new case in `registry.ts`'s switch, add an admin SPA option in `apps/web/src/features/suppliers-dropship/dropship-tab.tsx`.

### Categorisation

- Two-tier hierarchical taxonomy lives on the `categories` table — top-tier rows have `parent_id = NULL`, subcategories point at their parent. Hard cap at two tiers; if a sub-bucket gets unwieldy (e.g. Tops → T-shirts ends up with 30k SKUs) the answer is filters within the page, not more taxonomy depth.
- **Taxonomy is data in code at `apps/api/src/modules/catalogue/taxonomy.ts`**. The seven top-tiers + their subcategories are listed there; `seed-categories.ts` upserts them into the DB on every run. There's also a hidden `uncategorised` bucket for products that fall through the mapping rules.
- **Category assignment is rule-driven via `apps/api/src/modules/catalogue/category-mapping.ts`**. Each rule is `{ source?, productType?, categorisationContains?, nameContains?, ageGroupEquals?, assignTo }`. The backfill (`assign-categories.ts`) walks every product, applies rules top-to-bottom, first match wins. Anything that doesn't match lands in `uncategorised`. The script's end-of-run summary shows which categories grew + sample names from the unmatched bucket so the operator knows what rules to add next.
- Rules priority: context (hi-vis, sport, school) > age band (kids) > garment type. The brief's example: a hi-vis polo lives in `workwear-and-safety/hi-vis-tops-and-vests`, not `tops/polo-shirts`.
- **Mapping rules are committed code, not data**. The admin SPA's Categories page is read-only — it shows the tree + product counts so the operator can spot coverage gaps, but to actually change which products land where, edit `category-mapping.ts` and redeploy. Editing rules in the SPA is a deliberate V2 follow-up (it needs a "preview impact" mechanism we don't have yet).
- Storefront category pages live at `/shop/c/<top>` and `/shop/c/<top>/<sub>`. Filters (gender / brand / colour / size / price band / stock state) are URL-encoded query params so deep-links work + SEO crawls cleanly. Filter facets are computed server-side from the full category result before pagination so the sidebar counts stay representative.
- **One card per range, not per size and colour.** `apps/api/src/modules/storefront/listings.ts` groups a category's (or a search's) variants by range: each listing carries the range name, price span, colours, sizes (ordered by `sizes.ts`) and best stock state, and links to `/shop/<groupSlug>` where colour and size are picked. Filters still match single variants (a range shows when any variant matches); facet counts and paging count listings. A product whose range isn't published is listed alone, linking to `/shop/p/<slug>`.

### End of life (discontinued products)

- `products.end_of_life` means "we won't buy any more". The product **stays on sale until our warehouse and every supplier have none left**; then the daily `end-of-life-check` job (02:10 UK, before the Google feed build) hides it: `is_published = false`, `retired_at` set. A range whose every variant was hidden this way is hidden too (`product_groups.retired_at`). Code: `apps/api/src/modules/products/end-of-life.ts`.
- "None left" is strict: our stock = `IN_STOCK` / `RESERVED` / `IN_TRANSIT` units; a supplier figure we don't know (never polled, failed poll) counts as stock, so an outage never hides a line. `sku_not_found` counts as none.
- **Stock coming back brings it back**: at once when stock is booked in (stock adjustment ADD, GRN, inbound goods-in call `reviveRetired`), and at the next daily check for anything else (cancellations, reservations released, a supplier restocking, the flag taken off). Only what the check hid (`retired_at`) is ever brought back; a person publishing or hiding a product by hand takes it out of the check's hands. **No product record is ever deleted.**
- Who sets it: the admin product page (Storefront tab → End of life, reason `manual`), or the Ralawise importer (reason `supplier_discontinued`): SKUs the file marks discontinued, and on a whole-file run SKUs it no longer lists. The importer takes its own mark off again if Ralawise relists the SKU; it never touches a manual mark. Its summary prints "end of life marked / cleared" (a dry run prints what it would do).

### Google Merchant Centre feeds

- Each storefront channel gets an RSS product feed for Google's free listings: pure formatting in `apps/api/src/modules/catalogue/google-feed.ts`, catalogue reading in `google-feed.service.ts`, a CLI at `apps/api/scripts/build-google-feed.ts`, and a nightly `google-feed-build` worker job (02:40) that writes one file per shop into `GOOGLE_FEED_DIR` (the uploads volume, served by the API at `/uploads/feeds/<channel>.xml`).
- A second, supplemental feed per shop (`<channel>-stock.xml`, hourly at :15 via `google-feed-stock-build`) carries only id, price and availability, built from the same rows and filters as the nightly one. Google matches on the id; an unknown id is ignored. It exists because Google suspends accounts whose feed disagrees with the shop and a full Ralawise stock sweep takes ~7 hours.
- OFF by default: `GOOGLE_FEED_ENABLED`, plus `GOOGLE_FEED_SHOPS` as `channel-slug=https://origin` pairs.
- Google needs a brand plus a barcode or part number for clothing, so both importers carry brand/EAN/MPN/weight through (`products.brand`, migration 0037). Barcodes are validated to GTIN lengths — Ralawise writes "Not available" in that column. Uneek's API has no barcodes; `scripts/import-uneek-barcodes.ts` loads them from the account's product-data CSV.
- Items missing an image, price or link, or whose Ralawise image licence has expired, are left out and counted by reason. `google_product_category` is deliberately not sent (Google assigns it); our taxonomy goes in `product_type`.
- Plan and operational detail: `docs/GOOGLE-MERCHANT-CENTRE-PLAN.md`.

### Email system (Messaging)

- Every store email goes through `apps/api/src/modules/email`: one gate (`lib/gate.ts` `canSend`, the spec's class table as data), one sender (worker job `email-send`, token-bucket rate limit, `lib/sendgrid.ts` is the only SendGrid mail code), one event log (`email_sends`, `email_events`, fed by the signed webhook at `/api/v1/webhooks/sendgrid` and `/api/webhooks/sendgrid`). Spec, runbook, build log, blockers and handover: `docs/email/`.
- **`EMAIL_SEND_MODE`**: unset = the sender refuses to run; `sandbox` = SendGrid delivers nothing; `allowlist` = marketing and service mail only to `EMAIL_TEST_ALLOWLIST` (back-in-stock and order mail still go to everyone); `live` = real. Only a person sets `live`.
- Consent lives on `email_contacts.marketing_status` (`all` / `transactional_only` / `never`) and only changes through `ContactsService.setMarketingStatus`, which writes an `email_consent_events` row first — a DB trigger refuses anything else. Deliverability is a separate field.
- Four classes: `order_required` (always goes), `requested_service` and `service` (not to `never` or bad addresses), `marketing` (only `all`, plus gap / window / pause / unengaged rules).
- Unsubscribe and preferences pages are rendered by the API at `/email/*` and passed through by both storefronts. Emails link to `STOREFRONT_BASE_URL`.
- Admin: **Messaging** (`/messaging`). Claude: MCP server at `POST /api/mcp` (key scope `email:mcp`; `email:approve` for a person's key), tools in `docs/email/MCP.md`.
- Automations all ship OFF; turn them on in Messaging → Automations.
- **Lists:** a contacts import can tag every address with a list name (`email_contacts.lists`, e.g. `Maki`, `Friends`). The tag never decays, an address on several lists keeps them all, and a campaign segment targets them with `lists_any` (admin: "On any of these lists"). `consent_source` keeps only the first source, so use lists, not source, to target by origin.

### Messaging across shops and channels

- Spec and build log: `docs/messaging/`. Every shop is a **brand** (`message_brands`, keyed to its sales `channels` row); a new shop is a row, not code. Contacts are one combined list (`email_contacts`); `contact_brands` records each person's connection to each shop (order counts, first way in), filled from orders / sign-ups / baskets / back-in-stock requests, which carry `sales_channel_id` from the storefront's API key.
- Channels: `email` / `sms` / `whatsapp`. Addresses in `contact_addresses` (phones E.164, `modules/messaging/phone.ts`). Email consent stays `email_contacts.marketing_status`; SMS / WhatsApp consent in `contact_channel_consent`, changed only via `MessagingConsentService` (event first in `contact_consent_events`, trigger-guarded, append-only). Phone numbers from delivery addresses are stored with consent `none` (never marketing). Per-shop opt-outs: `contact_brand_optouts` (gate reason `brand_opt_out`).
- Each channel has its own switch: `EMAIL_SEND_MODE`, `SMS_SEND_MODE`, `WHATSAPP_SEND_MODE` (empty = off). The email sender only takes `channel = 'email'` sends.
- **Campaigns go out as a shop** (`email_campaigns.brand_id`, default = the shop at `STOREFRONT_BASE_URL`): its name, colours, links, From and unsubscribe page. Rendering runs inside a shop scope (`modules/email/lib/shop-scope.ts`, AsyncLocalStorage) that `storefrontBaseUrl()` reads; From comes from `lib/identity.ts`. A shop's unsubscribe link is `/email/u/<token>/<shop-slug>` and stops that shop only; the page also offers "stop everything".
- **SMS (Twilio) ships off.** It sends nothing while `SMS_SEND_MODE` is unset. The sender, job `sms-send`, works the `channel = 'sms'` rows of the same `email_sends` queue through its own gate, `modules/messaging/sms-gate.ts`, which checks SMS consent, the number, the shop's opt-out, the shared marketing gap and the quiet hours. The webhook `POST /api/webhooks/twilio` is signature-checked and handles delivery reports and STOP / START. Secrets are in env: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_WEBHOOK_URL`. Each shop has an **SMS sender**, a Messaging Service SID. The checkout's "Text me offers" box shows only with `STORE_SMS_CONSENT_ENABLED=true`. Go-live steps are in `docs/messaging/BUILD_LOG.md` (phase 4).
- **WhatsApp (Twilio) ships off.** It sends nothing while `WHATSAPP_SEND_MODE` is unset. It uses the same sender and gate as SMS (`processWhatsAppQueue`, job `whatsapp-send`). Outside a person's 24-hour reply window (`contact_addresses.last_inbound_at`) only approved templates can be sent, and marketing must use a `marketing` template. Templates live in `whatsapp_templates`, keyed by Twilio Content SID (admin: Messaging → Shops and lists). Each shop has a **WhatsApp sender**. The checkout box shows only with `STORE_WHATSAPP_CONSENT_ENABLED=true`. Go-live steps are in `docs/messaging/BUILD_LOG.md` (phase 5).
- **Audiences are rule trees** (`modules/messaging/audience-rules.ts`): `all` / `any` / `none` groups of rules such as `customer_of`, `connected_to`, `on_list`, `bought`, compiled to one parameterised SQL condition; the old flat segment still works. Saved audiences: `message_audiences`, used by name with `{"audience": "…"}`. Rules list: `docs/email/MCP.md`. Admin: Messaging → Audiences / Shops and lists.
- Code: `apps/api/src/modules/messaging/` (new: `brands`, `channels`, `consent`, `contacts`, `backfill`, `phone`, `audience-rules`, `audiences.service`, `messaging-admin.routes`; the older `messaging.routes.ts` / suppression files there are the original storefront messaging). History fill: `scripts/messaging/backfill.ts`.

### Claude connector (admin MCP)

- `POST /api/mcp` also serves `admin_` tools to an API key with the `admin:mcp` scope: everything the key's user can do in the web UI. Each call runs the admin's own route in-process (`app.inject`) as that user with a short JWT, so validation, Luca postings and side effects are identical to a click. Guide: `docs/MCP-CONNECTOR.md`.
- The key acts as the person who issued it (`api_keys.acting_user_id`, set by `POST /admin/api-keys` from the signed-in user). Issue and revoke keys in **Settings → Claude connector**.
- **claude.ai connects with OAuth** (`modules/mcp/oauth.routes.ts`): discovery documents, dynamic client registration, a CleverDeals sign-in and consent page, and authorisation codes with PKCE. The token it gets is an ordinary connector key acting as the person who signed in, so it is listed and revoked in Settings like any key. Its addresses come from `CONNECTOR_PUBLIC_URL` (else `APP_BASE_URL`), which must be `https://admin.cleverdeals.net` in production. The admin's nginx (`docker/web-nginx.conf`) passes `/oauth/` and those `/.well-known/` addresses to the API.
- Code: `apps/api/src/modules/mcp/` (`catalogue.ts` = the routes it may call and the refused list: `/auth`, `/admin/api-keys`, storefront / order-feed / webhook routes, and campaign approval without `email:approve`). Every call is written to `mcp_audit` (route and status, never the body).
- A new admin route is reachable by the connector automatically (through `admin_get` / `admin_request`). Add a named tool in `tools.ts` only for work done often, and list it in the doc (a test checks).

### Store Analytics (the shops' own visitor statistics)

- Replaces Google Analytics inside the admin (**Analytics** page). Spec and operations: `docs/ANALYTICS.md`. GA still runs behind the cookie banner for now.
- **Cookieless.** Each shop's `SiteStats` (root layout), `TrackProductView` (range and product pages), `AddToCartButton` and `PurchaseEvent` send events to the shop's own `POST /api/collect`, which forwards them with the visitor's IP and browser to `POST /api/v1/storefront/events` (storefront key; the shop = the key's channel). The API drops bots and hashes IP + browser + shop with a **daily random salt** (`web_salts`, deleted after two days) into the visitor id; the IP is never stored. Global Privacy Control and the privacy page's "Count my visits" switch turn it off; `STORE_SITE_STATS_DISABLED=true` turns it off for a shop.
- Each `web_events` row carries the **visit's source** (email / search / social / referral / paid / direct, `classify.ts`), copied from the visit's entry page to its later events that day. Our email links' `eid` credits the campaign (`email_campaign_id`); test sends never count.
- Visitors are counted **per UK day** (no cookie). Sales are **ex VAT**; cancelled orders never count.
- The shops no longer strip `utm_*` from `/shop/…` addresses (it cost every email click a redirect and lost the tags); the canonical link handles SEO.
- Admin routes `/api/v1/analytics/*`; campaign page "What happened next"; connector tools `admin_analytics_overview` / `_products` / `_campaign`. Worker job `analytics-nightly` (01:30 UK): daily totals into `web_daily_stats`, old salts deleted, events older than 13 months deleted.
- Code: `apps/api/src/modules/analytics/`, `apps/web/src/features/analytics/`, and in both shops `lib/site-stats.ts`, `components/site-stats.tsx`, `app/api/collect/route.ts`.

### eBay integration

- Turns the `ebay-uk` channel into a two-way connection (spec `docs/ebay/SPEC.md`, runbook `docs/ebay/RUNBOOK.md`, build log / blockers / handover in `docs/ebay/`). Rule-driven listings out through the **Inventory API**, stock and price kept in step, orders and cancellations in, tracking back. Admin: **Integrations → eBay** (Connection, Scope and rules, Listings, Not ready, Order errors, Delivery costs, Categories, Activity); every screen is a route under `/api/v1/ebay/*`.
- Client in `apps/api/src/integrations/ebay/` (REST + GraphQL transports, one file per eBay API, `FakeEbay` used whenever `EBAY_CLIENT_ID` is empty or in tests); the business logic in `apps/api/src/modules/ebay/`. Follow the Luca pattern: **every outbound call goes through `runLogged`** (`sync-log.ts`, table `ebay_sync_log`): a fixed idempotency key per entity and operation; an unknown outcome is read back from eBay (`reconcile`) before anything is sent again; secrets and buyer details are redacted.
- **Everything ships off.** `EBAY_ENV` (sandbox), `EBAY_LISTING_MODE` (empty / `dry-run` / `live`), `EBAY_STOCK_PUSH_ENABLED`, `EBAY_ORDER_IMPORT_ENABLED`, `EBAY_FULFILMENT_PUSH_ENABLED`, `EBAY_CANCEL_AUTO_APPROVE`. Every call asks `guard.ts` (`outboundMode(kind, channel)`) first; **Pause** (per channel, instant) refuses everything except order import. Never write `production` or `live` into a default, fixture or env file: only a person sets them.
- Site literals (`EBAY_GB`, GBP, en-GB, VAT, URLs) live only in `site-profile.ts`; a test refuses them anywhere else. A second eBay site is a profile plus a channel row. Channel settings (caps, buffers, policies, courier map, margin floor) are in `channels.config.settings` (`channel-settings.ts`), editable without a deploy.
- Listings: scope entries + rules decide what is listed (`scope.ts`, `rules.ts`), readiness checks decide whether it can be (`readiness.ts`, Not ready screen), the engine decides single or variation listing (`listing-engine.ts`, `group-engine.ts`), the hourly `ebay-listing-evaluate` queues and `ebay-listing-publish` sends. Product-level eBay choices are in `product_listing_settings` (NOT `product_channels`, which would hide the product from the shops).
- Stock: `stock.level_changed` (emitted only for products with a live eBay item, from reservations, allocations, write-offs, swaps and supplier polls) pushes falls within the minute; the hourly `ebay-stock-sync` sends rises and every other difference; the nightly `ebay-drift-check` reads eBay back, corrects and alerts. Quantity = warehouse free stock, else supplier stock less buffer, capped (`quantity.ts`).
- Orders: webhook `/api/webhooks/ebay` (signature-checked, stored in `ebay_notifications` first) and the 5-minute `ebay-order-poll` both feed `importEbayOrder`, idempotent on `ebay_order_links`. Orders are created VAT-inclusive through `OrderService.create`'s opt-in `grossPricing`, allocated, routed to suppliers, and get no shop emails. Unknown SKUs land in **Order errors**.
- Tracking: `order.dispatched` and supplier "mark shipped" queue `ebay-fulfilment-push`, one shipping fulfilment per parcel (`fulfilment.service.ts`, courier map `carriers.ts`). Cancellations: the decision table in `cancellation-decision.ts`; any Cancellation API doubt holds the order and alerts.
- Alerts: `raiseAlert` (one open row per cause, `ebay_alerts`); `ebay-alerts` (every 5 minutes) emails each new one once to `EBAY_ALERT_EMAIL` (else `SUPPLIER_ORDER_ALERT_EMAIL`) and watches for a stalled order poll. The digest has an eBay block. Connector tools `admin_ebay_status`, `admin_ebay_listings`, `admin_ebay_order_errors`.
- Tests: `modules/ebay/*.test.ts` against the fake and the test database (`testing.ts` has the rigs). `scripts/ebay/e2e-fake.ts` runs the whole flow against the fake; `scripts/ebay/sandbox-smoke.ts` is the real-sandbox check, run by a person with sandbox keys.

### Conversational search

- The Clothes Shop header carries a natural-language search bar that submits to `/shop/search?q=...`. The API's `/storefront/search` endpoint parses the customer query through Claude Haiku into a structured `ParsedQuery` (category slug + filters + keywords + confidence), then feeds the structured form into the same `CategoryService.listCategoryProducts` that backs `/shop/c/...`. If the LLM call fails, the day's budget is exceeded, or `ANTHROPIC_API_KEY` isn't set, the service falls through to a plain keyword search across product names — the customer always gets something.
- **No PII goes to Anthropic.** The customer's query text is the only customer-supplied data sent. The `llm_search_log` table mirrors that constraint — no IP, email, or session id columns. Used for cost tracking, top-queries-in-the-last-7-days reporting, and a future fine-tuning dataset.
- **Daily cost ceiling** via `LLM_SEARCH_BUDGET_GBP_PER_DAY` env (default £5). The service checks today's logged cost on every request; once the budget is hit, the LLM is skipped and we keyword-fall-through for the rest of the day.
- **24h cache** keyed on `sha256(lowercase trimmed query)`. Same input string → same parsed output without re-paying for tokens. In-memory per process — single-instance deploys are fine; multi-instance would either switch to Redis or accept the cost of duplicate parses across instances.
- The system prompt lives in `apps/api/src/modules/storefront/search/system-prompt.ts` and interpolates the taxonomy slugs at build time so adding / renaming a category in `taxonomy.ts` automatically propagates to the LLM's allowed-categories list. Model: `claude-haiku-4-5-20251001` by default, override via `ANTHROPIC_MODEL` env if Anthropic retires it.

---

## What's in this repo

A Turborepo monorepo with three deployable apps and one shared package:

1. **SMMTA-NEXT** — the core platform.
   - `apps/api` — Fastify + Drizzle + Postgres back end. The thing every other module talks to.
   - `apps/web` — Vite/React admin SPA. Product / group / order / refund / customer management for company operators.
2. **Filament Store** (`apps/store`) — the reference customer-facing storefront, currently running at **filament.cleverdeals.net** (Coolify, 165.84.215.47), selling 3D printer filament. The old address `filament.shop.cleverdeals.net` is **retired** (Nov 2026): its DNS pointed at the old VPS (165.84.215.138) with a certificate for another name, so never link to it. This is one tenant's deployment of the storefront module; the same module is intended to be re-skinned for other tenants over time. Single-axis variants (`colour`) only.
3. **Clothes Shop** (`apps/store-clothes`) — second storefront, friendly/colourful palette (warm cream + cheerful pink, Fraunces serif headings), drop-ship-sourced clothing. Same back end + admin SPA + data model. **Multi-axis variants** (`{ size, colour }`) via the `products.attributes` JSONB column and `productGroups.attribute_axes` array. Runs on port 5000 in production at `clothes.cleverdeals.net`. nginx + systemd templates at `infra/{nginx,systemd}/clothes-store.*.template` / `smmta-clothes-store.service.template`. Bootstrap channel + api-key with `npx tsx apps/api/scripts/bootstrap-clothes-shop.ts`.

**Filament Store specifics** (the first tenant): a sub-brand of CleverDeals.net, selling PLA / PETG / ABS / ASA / TPU spools (LANDU / Polymaker / Prusament etc.), 1.75mm × 1kg vacuum-sealed, customers are makers / engineers / hobbyists. **Despite older seed data still mentioning lamps / lighting in some test fixtures, the actual product is 3D printer filament.** Tenant-specific copy and assets live under `apps/store/` only.

The repo lives at https://github.com/roger296/smmta-next. Roger is the project owner.

---

## Repo structure

```
apps/
  api/           Fastify + Drizzle + Postgres back end (SMMTA-NEXT API). Port 3000 in prod.
  web/           Vite/React admin SPA. Login via pasted JWT (no user DB). Not deployed yet.
  store/         Next.js 15 + Tailwind 4 storefront (filament.cleverdeals.net). Port 4000 in prod.
packages/
  shared-types/  TS types shared across apps (must be built before apps/api compiles).
infra/
  nginx/         Production nginx server-block templates.
```

Workspaces are defined in the root `package.json` (`apps/*`, `packages/*`). Turbo orchestrates `dev`/`build`/`test`/`lint`/`db:*` — but CI builds workspaces individually so dependency order has to be explicit there (build `@smmta/shared-types` before `@smmta/api`).

Node 22+. Package manager pinned to `npm@11.9.0`. Tooling: TypeScript 5.8, Drizzle ORM 0.41, Fastify 5, Next 15.5, Vite (apps/web), Vitest, Playwright, Tailwind 4.

---

## Architecture decisions worth knowing

Most of these override what an older internal architecture doc says. The doc is **stale**; this file is current.

- **Variants are separate `products` rows linked by `group_id`**, NOT a `product_variants` table. A product group ("Landau PLA Basic 1.75mm 1kg") has many products (one per colour). The storefront groups them visually.
- **Per-product channel availability + per-channel pricing** lives in `channels` (reference: `filament-store`, `amazon-uk`, `ebay-uk`, `etsy-uk`, `shopify`) + `product_channels` (sparse join: empty = "all channels, base price"). `ChannelService.getChannelPrice()` is the single source of truth for "what does product X cost on channel Y". Storefront read endpoints scope by `api_keys.channel_id` — null on a key means "see everything" (operator/back-compat); set means "filter to products offered on this channel and use channel-specific prices". The Filament Store storefront key needs its `channel_id` set to the `filament-store` channel id once that key is rotated; before then, the storefront sees the back-compat "all products at base price" view.
- **Storefront content lives on SMMTA-NEXT `products` + `productGroups`** (heroImageUrl, seoDescription, slug, etc.). There is no separate storefront-only admin layer.
- **The admin's menu is trimmed per deployment with `VITE_HIDDEN_SECTIONS`** (build-time, comma-separated section keys = route path without the slash; `apps/web/src/lib/nav-sections.ts`). Navigation only: the routes stay.
- **Shipping labels are bought by the worker on `order.paid` (storefront only) and, when `SHIPPING_LABEL_ON_ALLOCATION` is on, on `order.allocated`**, which `OrderService.allocateStock` emits once every line has stock. The rule is `apps/api/src/modules/shipping/label-trigger.ts`; `ShippingLabelService.requestLabel` never buys twice, so an order that is paid and later allocated gets one label.
- **Products come in by file too.** Products → Import CSV (`POST /api/v1/products/import-csv`) reads the product download of the previous generation of this system as it is, or a plain sheet with SKU, Name, Price and Cost; the column map is in `apps/api/src/modules/products/product-csv-import.ts`. One product per stock code, updated in place on re-import (a blank cell never clears a value), rows sharing a group id or range name become a product group, unknown manufacturers are created, images are written only for a product that has none. Stock levels in the file are ignored: stock is booked in through goods received or reconciled with `scripts/import-stocktake.ts`.
- **Orders from outside come through one normalised shape.** The marketplace connectors, the admin's CSV import (native and legacy column layouts, told apart by their headings) and the API-key **order feed** (`POST /api/v1/order-feed/orders`, `GET /api/v1/order-feed/orders/:reference`, scopes `orders:write` / `orders:read`) all produce a `MarketplaceOrder` and go through `MarketplaceService.importOrders`. The sender's reference is the idempotency key; an unknown product code or warehouse refuses the whole order. `docs/ORDER-FEED.md` is the contract to hand to a caller.
- **Service-to-service auth uses Argon2-hashed `api_keys`**, not JWTs. Format: `smmta_<8hex-prefix>_<32hex-secret>` — exactly **47 chars** with **two underscores**. Naive regex `smmta_[A-Za-z0-9]+` truncates at the second underscore — always extract with `sed 's|^KEY=\(.*\)$|\1|'` instead. Stored as `<salt-hex>:<scrypt-hash-hex>` (the schema comment claims Argon2 but the code uses scrypt; either way, never store raw keys).
- **User auth uses `@fastify/jwt`** signing with `JWT_SECRET`. Admin operators sign in via `POST /api/v1/auth/login` (email + password) and receive a JWT, which the SPA stores in `localStorage.smmta_token` and presents as `Authorization: Bearer <jwt>`. Bootstrap the first admin with `npx tsx apps/api/scripts/create-user.ts --email <e> --name "<n>" --password <p>`. `apps/api/generate-test-token.ts` is a CI / dev-only fallback that mints an admin JWT without a users-table lookup — useful for tests but not the production login path. JWT verification is signature-only; the userId/companyId claims are not validated against the DB.
- **Single-tenant per deployment** — see the **Tenancy** section below. The JWT's `companyId` claim is no longer trusted: the auth middleware overwrites `request.user.companyId` with the singleton id read from `COMPANY_ID` (env var, defaults to `11111111-1111-4111-8111-111111111111` to match the existing Filament Store deploy). The `company_id` column is still present on every table — we did NOT drop it — and downstream service code keeps filtering by it; it's now just a constant.
- **Stock reservations use Postgres `SELECT ... FOR UPDATE SKIP LOCKED`**, 15-minute TTL. Storefront `/storefront/checkout/start` reserves stock; the Mollie webhook (or polling fallback) commits the reservation into an order. Concurrency-correctness covered by `apps/api/src/modules/storefront/reservation.concurrency.test.ts` (100 × 50 parallel test runs in CI).
- **Mollie integration uses the Payments API**, NOT the Orders API. Webhooks always re-fetch `GET /payments/:id` rather than trusting webhook payloads. Live keys configured.
- **SendGrid runs in sandbox mode** unless `NODE_ENV=production`. Real send paths covered by integration tests.
- **"Notify me when back in stock"** is a real flow now: customer submits the form on the PDP → storefront `POST /api/notify-me` → API `POST /api/v1/storefront/notify-me` upserts into `stock_notifications` (and optionally `newsletter_subscribers`). When a GRN books in free stock for that SKU, `NotifyMeService.fulfilForProduct` posts to the storefront's `POST /api/internal/send-back-in-stock`, which enqueues a `back_in_stock` outbox row that the existing `process-outbox` cron picks up. Free-stock semantics are the same `IN_STOCK`-only count `CatalogueService.availableQtyMap` uses, so the trigger never disagrees with the PDP. Pending row uniqueness is enforced by a partial unique index on `(productId, email) WHERE fulfilled_at IS NULL`, so a customer can re-enrol after a future stock-out.

---

## Tenancy

smmta-next is **single-tenant per deployment**. Each business that adopts smmta-next clones the repo and runs their own instance; cross-tenant filtering, JWT companyId enforcement, and "company A vs company B" test scenarios have been removed.

- The singleton company id lives in `COMPANY_ID` (env var). Default: `11111111-1111-4111-8111-111111111111` — matches the existing Filament Store production VPS, so a redeploy without setting `COMPANY_ID` doesn't break.
- `apps/api/src/shared/auth/company.ts` exposes `getSingletonCompanyId()`, the single source of truth. Read it at the top of any new module that needs the id; don't hardcode.
- The JWT auth middleware (`apps/api/src/shared/middleware/auth.ts`) overwrites `request.user.companyId` with the singleton, so a JWT carrying any companyId claim is accepted as long as the signature verifies. Downstream service code keeps filtering by `user.companyId`, but in practice that's always the singleton.
- The `company_id` column stays on every table as a placeholder for future change — we don't commit to a one-shot column drop.
- The api-keys middleware still uses each row's stored `company_id`. In production every key is issued under the singleton, so this is effectively the same value; tests that mint keys under a throwaway UUID (purely for fixture isolation) continue to work.
- A new install bootstraps the singleton via the install script in `infra/` (see §3 of the briefs); manual installs just need `COMPANY_ID` in `apps/api/.env` before first boot.

## Filament Store brand identity (locked 2026-05-06)

These tokens describe the **first tenant's** brand (Filament Store, sub-brand of CleverDeals.net). Future storefront tenants will replace the palette, fonts, and copy — keep tenant-specific styling contained to the files listed below so re-theming for the next tenant is a focused diff, not a hunt-and-replace.

Filament Store has its own visual identity but acknowledges the CleverDeals parent (Google → YouTube relationship: organisationally tied, visually distinct). **The storefront top-left logo is the CleverDeals horizontal logo**, with the "Filament Store" identity living in copy, hero, footer, and page chrome rather than a wordmark.

**Palette tokens (`apps/store/app/globals.css`):**

| Token | Hex | Use |
|---|---|---|
| `--brand-paper` | `#ECECE8` | Page background (concrete, warm off-white) |
| `--brand-bone` | `#F5F4F0` | Card / panel surface |
| `--brand-ink` | `#15161A` | Primary text, near-black |
| `--brand-muted` | `#6B6E76` | Secondary text |
| `--brand-border` | `#C7CCD1` | Hairline divider, steel |
| `--brand-accent-ice` | `#B4C6D2` | Hover, active swatch background |
| `--brand-accent` | `#3B5266` | Primary CTA, focus ring, link underline |

**Typography:** Inter via `next/font/google` (self-hosted at build time, no external runtime). `--font-body` (400/500), `--font-display` (600/700/800). Both come from the same family — visual cohesion + a single woff2 payload.

**Layout language:** `border-radius: 0` (sharp corners), hairline borders only, no card shadows, gap-px-on-bg-color divider grid for the catalogue. Bold typography over colour.

**Voice:** Confident, technical, no hype. Headline copy: "Filament that prints first time." Recurring spec strap: "1.75mm · 1kg · vacuum-sealed". Tagline: "Premium 3D printer filament — PLA, PETG, ABS, ASA, TPU. Tight tolerances, fast UK delivery." Footer ack: "Powered by CleverDeals" with link to cleverdeals.net. **No flash sales, no sponsored placements, no fake "was" prices** — explicitly stated in voice doc.

**Photography:** Clinical / catalogue (neutral background, sharp light, products centred). Product photos currently from `app.etailsupport.com` and `i.ebayimg.com` (allowed via `apps/store/next.config.js` remotePatterns).

**Contact email:** `sales@cleverdeals.net` — the one address customers are given in both shops (footer, legal pages, FAQ, checkout, the assistant) and the default From / Reply-To. Pages read it from `LEGAL.contactEmail` in each shop's `lib/legal.ts`; don't hard-code another. The old `orders@filament.shop…` and `orders@clothes.shop…` addresses are retired. (`unsubscribe@cleverdeals.net` is only the machine mailto in the List-Unsubscribe header.) When deleting the retired `filament.shop.cleverdeals.net` website records, remove only its A/AAAA records and leave any mail records until nothing sends from that name.

---

## Working preferences

These are user preferences gathered over many sessions. Apply by default; deviate only if explicitly told to.

- **Step-by-step everything.** When proposing a change, lay out the concrete commands / file edits / verifications in order, with brief notes on what each step does and what to look for in the output. Don't just hand over a wall of code.
- **One commit per fix / feature.** Don't bundle unrelated changes. If a follow-up edit comes up while working on something else, branch + PR it separately.
- **British English in UI copy** (colour, optimise, organisation). API wire formats follow upstream conventions (so JSON keys may stay American to match the Mollie API etc.) — match the upstream and document why if it diverges.
- **Run git from PowerShell directly**, not over WSL or via tunnels. Native Windows git is the source of truth for this repo. (Reason: Linux mounts of the NTFS workspace cache `.git` internals badly; sandbox git ops have corrupted index state in the past.)
- **Verify before recommending.** If a memory or earlier note claims a file/function/command exists, grep / read it before suggesting the user act on it. State changes; the recall might be stale.
- **Tag and deploy together.** Once a change is merged, the tag (`vX.Y.Z`) and the VPS deploy happen as one continuous operation — don't tag without deploying or deploy from main without a tag, because the tag is what makes the deployed version reproducible later.

---

## VPS deployment

The VPS hostname is `striped-acrobats.metalseed.io` (referred to internally as "the VPS"). The deploy reality on the VPS deviates from the original deploy guide in several places. **Defer to the VPS reality** when the doc says otherwise:

| Older doc says | VPS reality |
|---|---|
| `/opt/smmta-next` | `/home/smmta/smmta-next` (`~/smmta-next`) |
| `/etc/smmta/api.env` | `~/smmta-next/apps/api/.env` (loaded by systemd `EnvironmentFile=`) |
| `/etc/smmta/store.env` | `~/smmta-next/apps/store/.env` |
| `node dist/server.js` for API | `tsx src/server.ts` (transpile on the fly) — api unit's `ExecStart` |
| `/usr/bin/node` | `/home/smmta/.nvm/versions/node/v22.22.2/bin/node` (NVM) |
| Storefront on port 3000 | Storefront on port **4000** (API took 3000 first) |
| API on port 8080 | API on port 3000, `HOST=0.0.0.0` (should be `127.0.0.1` — TODO, locked behind nginx) |
| Postgres as systemd service | Postgres in **Docker** (`docker compose exec postgres psql -U smmta -d <db> -c "..."`) — no `postgres` system user |
| `sudo -u postgres psql` | The same `docker compose exec` pattern |

Two logical Postgres databases on the same Docker container: **`smmta_next`** (SMMTA-NEXT — products, orders, customers, api_keys, etc.) and **`smmta_store`** (storefront-side: cart sessions, idempotency, outbox). `DATABASE_URL` in apps/api/.env points to `smmta_next`; storefront `DATABASE_URL` in apps/store/.env points to `smmta_store`.

**TLS / certs (old VPS, historical):** Let's Encrypt issued by certbot on `filament.shop.cleverdeals.net`, now retired. Production runs on Coolify, whose proxy issues the certificates for every domain listed on a service (store: `https://filament.cleverdeals.net`). Auto-renews; cert is healthy as of the last verified deploy. nginx config at `/etc/nginx/sites-enabled/filament.shop.cleverdeals.net.conf` includes the HTTP→HTTPS 301, HSTS (`max-age=31536000; includeSubDomains; preload`), and proxies to the storefront on `:4000`.

**Standalone build gotcha:** `next build` with `output: 'standalone'` does NOT copy `apps/store/.next/static` or `apps/store/public`. After every build, recreate the symlinks:

```bash
mkdir -p apps/store/.next/standalone/apps/store/.next
ln -sfn $(pwd)/apps/store/.next/static apps/store/.next/standalone/apps/store/.next/static
[ -d apps/store/public ] && ln -sfn $(pwd)/apps/store/public apps/store/.next/standalone/apps/store/public
```

**Standard storefront deploy sequence (VPS):**

```bash
cd ~/smmta-next
git fetch --tags
git checkout vX.Y.Z
npm run build -w @smmta/store
# (recreate symlinks — see above)
sudo systemctl restart smmta-store
sleep 3
curl -fsS http://127.0.0.1:4000/healthz && echo " ← store healthy"
```

**API deploy:** the API systemd unit (`smmta-api`) runs `tsx src/server.ts` directly, so a build isn't strictly required, but `npm run build -w @smmta/api` is harmless. After code changes: `sudo systemctl restart smmta-api && curl -fsS http://127.0.0.1:3000/health`.

---

## Common workflows

**Generate a JWT for the admin SPA / direct API calls:**

```bash
cd ~/smmta-next/apps/api
npx tsx generate-test-token.ts
# Prints a 30-day admin JWT. Use as Authorization: Bearer <token>.
# Edit the userId / companyId in the script if you need stable IDs.
```

**Mint a new storefront API key (`smmta_<prefix>_<secret>`):**

```bash
cd ~/smmta-next
npx tsx apps/api/scripts/issue-store-key.ts
# Outputs `KEY=smmta_<prefix>_<secret>` — paste into apps/store/.env as
# SMMTA_API_KEY=... and `sudo systemctl restart smmta-store`.
```

**Reseed the storefront catalogue from the Landau xlsx:**

```bash
cd ~/smmta-next
CATALOGUE_XLSX_PATH=./.tmp-catalogue.xlsx npm run seed:storefront -w @smmta/api
# WARNING: wipes the Storefront Demo company catalogue first. Don't run if
# you've made admin-side product edits you want to keep. The CI fixture lives
# at apps/api/test/fixtures/catalogue.xlsx.
```

**Run the e2e suite locally:**

```bash
# Prereq: docker compose up -d (postgres), API + storefront running locally.
npm run e2e -w @smmta/store
```

**Trigger a supplier-poll manually (drop-shipping):**

```bash
cd ~/smmta-next
DATABASE_URL=... npx tsx apps/api/scripts/run-supplier-poll.ts
# Optional flags: --supplier-id <uuid> | --ignore-cadence
# On Coolify the worker polls by itself when SUPPLIER_POLL_ENABLED=true:
# one lane per supplier (apps/api/src/worker/supplier-loops.ts), each run
# when that supplier's pollIntervalMinutes has passed, so a multi-hour
# Ralawise sweep never holds up Uneek.
```

**Run the supplier-order placer manually:**

```bash
cd ~/smmta-next
DATABASE_URL=... npx tsx apps/api/scripts/run-supplier-order-placer.ts
# Sends PENDING supplier_orders rows. On Coolify the worker runs a pass every
# minute when SUPPLIER_ORDER_PLACING_ENABLED=true (off by default: these are
# real orders). Rows are queued by the create-supplier-orders handler on
# order.paid, one per (order, supplier). An order is only resent when it
# certainly never reached the supplier (connection refused, 429, 503); a
# timeout or other 5xx is FAILED with an email to SUPPLIER_ORDER_ALERT_EMAIL,
# for a person to check the supplier before pressing Retry in the admin.
```

**(Re-)assign category IDs from the rule set:**

```bash
cd ~/smmta-next
set -a; . ./apps/api/.env; set +a
# First time only: seed the taxonomy rows.
npm run seed:categories -w @smmta/api
# Apply rules + write products.category_id. Idempotent.
npm run assign-categories -w @smmta/api
# Optional flags:
#   --dry-run     preview without writing
#   --limit=1000  process only the first N products (smoke test)
# End-of-run summary shows per-category counts + sample uncategorised
# product names so you can see what rules to add next. Rules live in
# `apps/api/src/modules/catalogue/category-mapping.ts` — edit + redeploy
# + re-run after a rule change.
```

**Bulk-import the Ralawise catalogue (drop-shipping):**

```bash
cd ~/smmta-next
# CSV file ~204 MB at /home/smmta/.tmp.Ralawise/CustomerDataFull.csv on VPS.
# Cost prices are CSV column 46 (`Single Price`); retail = cost × markup,
# 1.35 by default (Roger's rule; the Uneek importer uses the same default).
DATABASE_URL=... \
  RALAWISE_CSV_PATH=/home/smmta/.tmp.Ralawise/CustomerDataFull.csv \
  npm run seed:ralawise-catalogue -w @smmta/api -- --publish
# Optional flags: --limit=N | --dry-run | --markup=X.Y | --channel=<slug>
# Streaming + batched (1000 rows/tx). Full 103k catalogue: ~30 min.
# Idempotent — re-running upserts in place; admin-edited price overrides
# in product_channels are protected. See apps/api/scripts/RALAWISE_IMPORT_NOTES.md.
```

**Seed demo data for both stores:**

```bash
cd ~/smmta-next
DATABASE_URL=... ENCRYPTION_KEY=... npm run seed:demo -w @smmta/api
# Idempotent. Inserts the two storefront channels (filament-store +
# clothes-shop), one demo Uneek supplier, and a small Clothes Shop
# catalogue with size+colour variants and stub stock counts. Run after
# `npm run seed:storefront -w @smmta/api` to also have Filament Store
# data in place.
```

The home-page H1 assertion is regex `/filament/i` — survives copy tweaks but still proves the homepage rendered.

---

## CSP and security headers

The storefront sets:
- `Strict-Transport-Security` — set in nginx (always), redundantly in `next.config.js` for prod
- `script-src 'self' 'unsafe-inline' https://www.googletagmanager.com` — `'unsafe-inline'` is required because Next 15 RSC inlines hydration scripts (long-term fix is nonce-based CSP via middleware, TODO); googletagmanager.com serves gtag.js for Google Analytics.
- `connect-src 'self' https://api.mollie.com https://*.sentry.io https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com <api host>`

**Google Analytics** (`lib/analytics.ts`, `components/analytics-consent.tsx`, `components/purchase-event.tsx` in **both** storefronts): GA4 Measurement ID `G-3RJWFM59VV`. Every CleverDeals storefront shares that one property — reports separate the shops by hostname — so a new shop copies the id rather than minting one. Nothing from Google loads until the visitor accepts the cookie banner (UK PECR); "Cookie settings" in the footer reopens it, and a refusal deletes the `_ga` cookies. `STORE_ANALYTICS_DISABLED=true` turns analytics and the banner off — CI's e2e job sets it so the banner cannot cover elements Playwright clicks.
- Both shops send `add_to_cart` (from `AddToCartButton`, given an `item` prop) and `purchase` (from the confirmation page). `gaEvent` is a no-op unless the tag is running, which only happens after consent, so no call site checks for it. The confirmation page retries for a few seconds — a page's effects run before its layout's — and claims the order in `localStorage` only once the event has actually gone, so a refresh never counts a second sale.
- `img-src` covers picsum + the catalogue image hosts (app.etailsupport.com, i.ebayimg.com)
- `frame-ancestors 'none'`, `object-src 'none'`, `form-action 'self' https://www.mollie.com`

If a customer-facing browser ever hits a CSP violation, check `apps/store/next.config.js` first — the CSP is a single `csp` constant assembled from a deny-by-default base.

---

## Repository conventions

- **Branch naming:** `feat/<short-description>`, `fix/<short-description>`. Tag releases as `vX.Y.Z`.
- **Commit messages:** Conventional Commits (`feat(scope): subject`, `fix(scope): subject`). Body explains *why*, not just what.
- **Claude merges and pushes PRs** via the `gh` CLI — Roger does not want to do it by hand in the
  web UI. Use a merge commit for a branch whose individual commits are worth keeping; squash a
  small single-concern branch. Always verify the merge actually landed (`gh pr view <n>` shows
  `MERGED` and `origin/main` HEAD is the merge commit) **before** tagging — a missed "Confirm
  merge" once left a release tag on the wrong commit.
- **CI:** `.github/workflows/e2e.yml` runs the full Postgres + API + storefront + Playwright + concurrency stress test stack on PRs that touch `apps/store/**`, `apps/api/src/modules/storefront/**`, `apps/api/scripts/**`, or the workflow itself. Lighthouse CI runs on `apps/store/**` PRs too (`lhci.yml`).
- **`.tmp-*` files** at the repo root are gitignored deliberately — reserved for ad-hoc imports (e.g. the production `.tmp-catalogue.xlsx`). The CI fixture is a small committed `apps/api/test/fixtures/catalogue.xlsx`.

---

## Known follow-ups (not blocking)

**Open-source readiness:**
- **LICENSE file** — needed before anyone else can legally fork / reuse the project. Intent is a permissive licence (MIT or Apache-2.0); pick and commit one.
- **README.md** — there's no top-level README yet. Needs an "About / install / deploy / contribute" pass for first-time visitors.
- **Docker-compose recipe** — `docker compose up` should bring up Postgres + API + storefront for a clean local dev / first-time-self-hoster experience. Today only Postgres is in compose; API + storefront are run manually.

**Storefront / Filament tenant:**
- **Admin SPA deployment** — `apps/web` is built but not deployed anywhere. Plan: `smmta.cleverdeals.net` (or a chosen subdomain) → static Vite build served by nginx, with `/api/v1/*` proxied to the API.
- **API security hardening** — set `HOST=127.0.0.1` in `apps/api/.env` so only nginx reaches it (currently `0.0.0.0`).
- **Sudoers** — add `smmta ALL=(root) NOPASSWD: /bin/systemctl restart smmta-store` so deploy scripts don't prompt for a password.
- **SendGrid SPF + DKIM** for the shop's sending domain before serious email volume — emails will land in spam without it.
- **Admin SPA UI for product groups** — currently editable via direct API calls / DB; needs a proper page in `apps/web`.
- **Soft-delete in the seed** — the seed wipes orders/order_lines on rerun, breaking when there are real customer orders. Should soft-delete instead.
- **Nonce-based CSP** — replace `'unsafe-inline'` for `script-src` with per-request nonces in middleware.

**Operational quirks worth knowing:**
- **Storefront caches with 60s `revalidate`.** Admin edits to products/groups appear within 1–2 minutes, not instantly. Don't chase apparent "missing edits" inside that window.

---

## Reference

- **Repo:** https://github.com/roger296/smmta-next
- **Storefront live URL:** https://filament.cleverdeals.net (`filament.shop.cleverdeals.net` is retired; don't link to it)
- **Project docs folder** (runbooks, deploy guide, patch history, lives outside the repo): `C:\Filament Store\` on Roger's machine.
- **Architecture doc:** older internal document at `C:\Filament Store\` — refer to but treat as **superseded** by this CLAUDE.md and the code itself wherever they conflict.
