# eBay integration — codebase context (survey)

Written by the pre-build survey on 2026-12-07. It records what the repository looked like at
commit `9e4ae3f` (docs(ebay): build spec and unattended build runbook) so a builder can write code
without re-reading everything. All paths are relative to the repo root unless they start with `/`.
API paths below are under `apps/api/src/` unless stated.

> Section 0 also added the `EBAY_*` environment keys (`config/env.ts`, `.env.example`), the
> folders `integrations/ebay/`, `modules/ebay/`, `scripts/ebay/`, `test/fixtures/ebay/` and the
> `npm run test:ebay` script. Later sections add migrations from `0059`.

---

## 1. Environment handling

- **File:** `config/env.ts`. One zod object `envSchema`; `export type Env = z.infer<typeof envSchema>`.
- `getEnv(): Env` parses `process.env` once and caches; `resetEnvForTests()` clears the cache.
- `export const ENV_KEYS: readonly string[] = Object.keys(envSchema.shape)`.
- **Booleans:** `envBool(default)` (not exported) — accepts boolean or string; `false/0/no/off/''`
  → false, `true/1/yes/on` → true, anything else → the default (silently). Never use
  `z.coerce.boolean()` (it reads `'false'` as true; the file explains why).
- **Enums:** e.g. `NODE_ENV: z.enum([...]).default('development')`; send modes use
  `sendModeSchema = z.preprocess(v => v === '' ? undefined : v, z.enum(['sandbox','allowlist','live']).optional())`
  so an empty string means unset. `CHAT_CLASSIFIER_ENABLED` uses `z.enum(['true','false']).transform`.
- Numbers: `z.coerce.number()` (often `.int()`); strings: `z.string().default('')`.
- `ENCRYPTION_KEY` is **not** in the schema — `shared/crypto/encrypt.ts` reads `process.env` directly.
- `.env.example` files: **root `/.env.example`** (the one the test checks, 243 lines; already has an
  `EBAY_*` block at lines ~210-243), plus `apps/web/.env.example`, `apps/store/.env.example`,
  `apps/store-clothes/.env.example`.
- **Coverage test** `config/env.coverage.test.ts`: reads `../../.env.example` relative to cwd
  (vitest runs with cwd `apps/api`), takes every non-blank, non-`#` line's text before `=`, and
  asserts every `ENV_KEYS` entry is present except `ALLOWED_MISSING = {BACKUP_RCLONE_REMOTE,
  BACKUP_DIR, LOG_LEVEL}`. One-directional: extra keys in `.env.example` are fine. A second
  `describe('envBool')` checks falsey/truthy spellings on `LUCA_ENABLED`, `SENDGRID_SANDBOX`.

## 2. Migrations

- **Folder:** `db/migrations/`. Latest committed: **`0058_site_stats.sql`** (journal idx 58, tag
  `0058_site_stats`). (`0059_ebay_foundation` exists uncommitted — see banner.)
- **Journal:** `db/migrations/meta/_journal.json` — entries `{ idx, version: "7", when: <ms>, tag:
  "NNNN_name", breakpoints: true }`; every migration has `meta/NNNN_snapshot.json`.
- **Generated, not hand-written:** `cd apps/api && npx drizzle-kit generate --name <name>` writes
  `NNNN_<name>.sql` + snapshot from the schema. Hand-written SQL (triggers, functions, seed
  `INSERT`s) is **appended** to the generated file (e.g. `0018_filament_core_schema.sql`,
  `0043_email_core.sql`, `0053_messaging_foundation.sql`; `0006_mean_cannonball.sql` inserts the
  channels). Statements are separated by `--> statement-breakpoint`.
- **Apply:** `npm run db:migrate -w @smmta/api` (`drizzle-kit migrate`). The API container runs
  migrations on every boot (`docker/api-entrypoint.sh`): a failing migration takes the API down.
- **Drizzle config** `apps/api/drizzle.config.ts`: `schema: './src/db/schema/index.ts'`,
  `out: './src/db/migrations'`, `dialect: 'postgresql'`, url = `DATABASE_URL` or the localhost default.
- **Schema index** `db/schema/index.ts` re-exports every schema file (`export * from './x.js'`).
  Column helpers in `db/schema/common.ts`: `pk()` (uuid defaultRandom), `companyId()` (uuid not
  null), `auditTimestamps` (`createdAt`, `updatedAt`, `deletedAt`), `oldId()`. Shared pgEnums live
  in `common.ts`.
- **Tests and the DB:** `apps/api/vitest.config.ts` → `setupFiles: ['./test/setup.ts']`,
  `fileParallelism: false`, 30 s timeouts, include `src/**/*.test.ts`, `scripts/**/*.test.ts`,
  `test/**/*.test.ts`. `test/setup.ts` sets `DATABASE_URL = TEST_DATABASE_URL ?? DATABASE_URL ??
  postgresql://smmta:smmta@localhost:5432/filament_test` and `NODE_ENV=test`. There is **no
  migrate-in-test helper**: the DB must be migrated beforehand. CI (`.github/workflows/api-checks.yml`)
  uses `DATABASE_URL=…/smmta_test`, runs `db:migrate`, then `npx vitest run` from `apps/api`
  (excluding reservation.concurrency, image-upload.routes, agent.service tests).

## 3. Luca client, gl_posting_log, Mollie factory/fake, crypto

- `integrations/luca/luca-client.ts`: `class LucaClient { constructor(baseUrl?, timeoutMs?) }` —
  private `request<T>()` wraps `fetch` with AbortController timeout (`LUCA_API_TIMEOUT_MS`);
  methods `postTransaction(req)`, `getPeriodStatus`, `yearEndClose`, `createAccount`, `listAccounts`,
  `getAccountBalance`, `queryJournal`, `getTrialBalance`. `class LucaApiError extends Error`
  (status, `responseBody`).
- `integrations/luca/luca-gl.service.ts`: `class LucaGLService { constructor(client?: LucaClient) }`;
  public `postCustomerInvoice(db, {...})`, `postInvoiceCOGS`, `postCustomerCreditNote`,
  `postCreditNoteCOGSReversal`, `postGoodsReceivedNote`, `postSupplierInvoice`,
  `postSupplierCreditNote`, `postCustomerPayment`, `postSupplierPayment`, `postStockAdjustment`.
  Each builds a `LucaPostTransactionRequest` with `idempotency_key: glIdempotencyKey(prefix, entityId)`
  and calls private `post(db, {companyId, entityType, entityId, request})`: returns `''` if
  `!LUCA_ENABLED`; else inserts a PENDING `gl_posting_log` row **in the caller's tx**, calls Luca,
  updates SUCCESS/FAILED, and **re-throws on failure** so the caller rolls back.
- `shared/utils/idempotency.ts`: `glIdempotencyKey(prefix, entityId, version = 1)` →
  `${prefix}-${entityId}-v${version}`; `derivePeriodId(date)` → `YYYY-MM`.
- `db/schema/gl-posting-log.ts` `glPostingLog` (`gl_posting_log`): `id, companyId, entityType
  varchar50, entityId varchar100, lucaTransactionType, lucaTransactionId, idempotencyKey varchar200
  UNIQUE, amount decimal, description, status glPostingStatusEnum ('PENDING','SUCCESS','FAILED',
  'RETRYING') default PENDING, errorMessage, retryCount int, requestPayload jsonb, responsePayload
  jsonb, …auditTimestamps`.
- `integrations/mollie/index.ts`: `getMollie(): MolliePort` caches; returns `new FakeMollie()` when
  `NODE_ENV === 'test'` **or** `MOLLIE_API_KEY` empty, else `new MollieClient(key)`.
  `setMollieForTests(port)`, `resetMollieForTests()`; re-exports types, `FakeMollie`, `MollieClient`.
- `integrations/mollie/mollie.fake.ts`: `class FakeMollie implements MolliePort` — in-memory
  `createPayment`, `getPayment`, `refundPayment`, `createCustomer`, `chargeMandate`, test controls
  `setStatus(id, status, method?)`, `setMandateCharges(id, outcome)`, `reset()`.
  Same pattern in `integrations/sendgrid/sendgrid.ts` (`getSendGrid`, `FakeSendGrid`,
  `setSendGridForTests`, `resetSendGridForTests`) and `integrations/openrouter/index.ts`.
- `shared/crypto/encrypt.ts` exports: `encrypt(plaintext: string): string` (throws on empty),
  `decrypt(stored: string): string`, `safeEqual(a, b): boolean` (timing-safe), `resetCryptoForTests()`.
  AES-256-GCM, 12-byte IV, key = scrypt(`ENCRYPTION_KEY` ?? `JWT_SECRET`, salt `smmta-encrypt-v1`).
  Format `<iv-hex>:<authTag-hex>:<ciphertext-hex>`.

## 4. The worker

- `apps/worker/src/index.ts` is a thin process: loads `.env` / `../api/.env`, `initSentry('worker')`,
  optional `/healthz` on `WORKER_HEALTH_PORT`, `startWorker()` from `@smmta/api/worker`, SIGTERM
  shutdown. All logic is in `apps/api/src/worker/`.
- `worker/registry.ts`:
  - `HANDLER_QUEUES = ['compose-message', …, 'create-shipping-label', 'create-pick-note',
    'send-dispatch-email', 'create-supplier-orders', 'email-verify', 'email-order-placed'] as const`;
    `type HandlerQueue`.
  - `EVENT_HANDLERS: Partial<Record<DomainEventType, HandlerQueue[]>>`, e.g.
    `'order.paid': ['create-shipping-label','create-pick-note','create-supplier-orders','email-order-placed']`,
    `'order.created': ['create-pick-note','email-order-placed']`, `'order.allocated': ['create-shipping-label']`,
    `'order.released': ['create-pick-note','create-shipping-label']`,
    `'order.dispatched': ['send-dispatch-email']`, `'stock.replenished': ['back-in-stock-fanout']`.
  - `interface ScheduledJob { name; cron; description; tz?: string /* IANA, UTC when absent */ }`;
    `SCHEDULED_JOBS: ScheduledJob[]`, e.g.
    `{ name: 'analytics-nightly', cron: '30 1 * * *', tz: 'Europe/London', description: '…' }`;
    spreads `EMAIL_SCHEDULED_JOBS` from `modules/email/jobs/schedule.ts`.
  - `RETRY_POLICY: Record<string, {retryLimit, retryDelay /* seconds */}>`, e.g.
    `'create-shipping-label': { retryLimit: 6, retryDelay: 120 }`; `DEFAULT_RETRY = {3, 15}`;
    `retryPolicyFor(queue)`; `DEAD_LETTER_QUEUE = 'dead-letter'`.
  - Extensions: `registerReaction(eventType, queue)` (queue must match `<key>-<name>`),
    `extensionQueues()`, `handlersFor(eventType)` (core + extension), `clearReactions()`.
- `worker/handlers.ts`: `type JobHandler = (data: unknown, logger: Logger) => Promise<void>`;
  `setHandler(queue, fn)`, `getHandler`, `installStubHandlers(logger)` (no-op for any queue/job
  without a handler), `workQueue(boss, queue, logger)`, `resetHandlersForTests()`.
- `worker/feature-handlers.ts`: `installFeatureHandlers(logger)` registers real handlers with
  `setHandler('<queue>', async (data) => {...})`. Event-driven jobs receive `{ eventId, eventType }`
  and re-read `domain_events` for the payload (helper `eventPayload<T>(data)` in
  `modules/email/jobs/event-payload.ts`). Email handlers come from `installEmailHandlers(logger)`
  (`modules/email/jobs/handlers.ts`).
- **To add a handler:** add the queue name to `HANDLER_QUEUES`, map the event in `EVENT_HANDLERS`,
  optionally a `RETRY_POLICY` entry, and `setHandler` in `feature-handlers.ts`. **To add a cron:**
  append to `SCHEDULED_JOBS` (`tz` optional) and `setHandler(job.name, …)`.
- `worker/index.ts`: `startWorker(opts)` → `startBoss()`, `installFeatureHandlers`,
  `installWorkerExtensions`, `installStubHandlers`, `setupQueues()` (createQueue + updateQueue with
  `policy: 'short'`, retry policy, dead-letter), `workQueue` for every queue, `boss.schedule(name,
  cron, undefined, tz ? {tz} : undefined)`, `runDispatchLoop(boss)` (~10 s outbox poll), supplier
  loops behind `SUPPLIER_POLL_ENABLED` / `SUPPLIER_ORDER_PLACING_ENABLED`. Re-exports
  `emitDomainEvent`, `getRecentJobFailures`, registry constants, `setHandler`, `checkHealth`.
- `worker/dispatcher.ts`: `dispatchOne(boss, eventId, opts)` — tx with `SELECT … FOR UPDATE SKIP
  LOCKED` on unprocessed row, `boss.send(queue, {eventId, eventType}, {singletonKey:
  \`${eventId}:${queue}\`, retryLimit, retryDelay, deadLetter})` per handler, then sets
  `processed_at`. `dispatchPending(boss, {limit=100})`, `runDispatchLoop(boss, {intervalMs, logger})`.
- `worker/pgboss.ts`: `getBoss()` (pg-boss on `DATABASE_URL`, schema `PGBOSS_SCHEMA`,
  `archiveCompletedAfterSeconds: 3600`, `deleteAfterDays: 7`), `startBoss()`, `stopBoss()`.
- `worker/job-failures.ts`: `getRecentJobFailures(limit = 50): Promise<JobFailure[]>` — union of
  `<schema>.job` and `<schema>.archive` where `state = 'failed'`; `[]` if pg-boss tables absent.
- `worker/supplier-loops.ts`: plain `setInterval` loops (not pg-boss crons) because a Ralawise sweep
  runs for hours. `startSupplierPollLoops({logger, intervalMs = 5 min, …})` — one lane per supplier
  from `listPollableSupplierIds()` (`isDropshipActive && connectorKind != 'NONE' && !deletedAt`),
  skips a supplier still in flight, calls `runSupplierPoll({onlySupplierId, respectCadence: true})`
  (`workers/supplier-poll.worker.ts`; cadence = supplier `pollIntervalMinutes`).
  `startSupplierOrderPlacerLoop({logger, intervalMs = 60 s})` runs `runSupplierOrderPlacer()`, never
  overlapping. Both return `{ stop, runOnce }`; timers are `unref`'d.

## 5. Domain events

- `shared/events/types.ts`: `DOMAIN_EVENT_TYPES` const array → `type DomainEventType`. Commerce:
  `order.placed, order.created, order.lines_changed, order.allocated, order.held, order.released,
  order.paid, order.dispatched, order.cancelled, order.refunded, order.awaiting_payment,
  order.payment_received, order.payment_overdue, order.lapsed_unpaid, basket.abandoned`; shipments
  `shipment.created/eta_changed/arrived/short_shipped`; `stock.replenished, stock.allocation_broken,
  price.changed`; interest, user/consent/suppression, subscription, draft/message, `email.contact_created`.
  `AggregateType = 'order'|'shipment'|'stock'|'user'|'interest'|'prospective'|'subscription'|'draft'|'consent'|'email_contact'`.
  `EmitDomainEventInput { eventType; aggregateType?; aggregateId?; payload: Record<string, unknown>; companyId? }`.
- Payloads are **untyped jsonb**; actual shapes by emitter:
  - `order.created` (`modules/orders/order.service.ts` `create`): `{ orderId, orderNumber, source: input.sourceChannel ?? 'MANUAL' }`.
  - `order.paid` (`modules/storefront/reservation.service.ts` `convertReservation`): `{ orderId, orderNumber, source: 'storefront' }`;
    (`modules/payments/preorder.service.ts`): `{ orderId, paymentRef }` (no source → no label).
  - `order.allocated` (`order.service.ts` `allocateStock`, `order-lines.service.ts` `edit`): `{ orderId, orderNumber, source: order.sourceChannel }`.
  - `order.dispatched` (`modules/shipping/ship-order.service.ts` `commitShipment`): `{ orderId, invoiceId, shippedDate }` — **no courier/tracking; read them off `customer_orders`**.
  - `stock.replenished` (`modules/inbound/inbound.service.ts` `goodsIn`): `{ sku, qty, pool: 'warehouse' }` — only on a 0→>0 transition from inbound shipments; **GRN and stock adjustments do not emit it**.
  - `order.cancelled` is emitted only by `preorder.service.ts` (`{ orderId, reason, wasPaid }`). `OrderService.changeStatus('CANCELLED')`, `OrderService.delete` and storefront `cancelOrder` emit **nothing**.
  - `order.lines_changed`: `{ orderId, orderNumber }`. `order.held` / `order.released` from `order-hold.service.ts`.
- `shared/events/emit.ts`: `emitDomainEvent(tx: DbTx, input): Promise<{id}>` inserts into
  `domain_events` (the **outbox**). `DbTx = Parameters<Parameters<Db['transaction']>[0]>[0]`; must be
  called inside `db.transaction(async (tx) => …)`. `shared/events/index.ts` re-exports.
- `db/schema/events.ts` `domainEvents` (`domain_events`): `id, companyId, eventType text, aggregateType
  text, aggregateId uuid, payload jsonb, createdAt, processedAt` (partial index on unprocessed).
  New event types need no migration (text column) — just add to `DOMAIN_EVENT_TYPES`.

## 6. Channels

- `db/schema/channels.ts`: `channelKindEnum = ['STOREFRONT','MARKETPLACE']`.
  `channels`: `id, slug varchar80 (unique channels_slug_unq), kind, displayName, isActive bool
  default true, config jsonb, …auditTimestamps` (+ uncommitted `accountId`).
  `productChannels` (`product_channels`): `id, productId → products (cascade), channelId → channels
  (cascade), isOffered bool default true, priceOverrideGbp decimal(18,2) null, …auditTimestamps`;
  unique `(productId, channelId)`.
- `modules/channels/channel.service.ts` `class ChannelService`: `listActive(): ChannelRow[]`,
  `getBySlug(slug): ChannelRow|null`, `getRulesForProduct(productId, basePriceGbp: string)`,
  `upsertRulesForProduct(productId, rules[])` (deletes rows equal to default to keep it sparse),
  **`getChannelPrice(productId: string, channelId: string): Promise<string | null>`** — no row →
  base `products.minSellingPrice ?? '0'`; row with `!isOffered` → null; else override ?? base.
- **Storefront offered rule** (`modules/storefront/catalogue.service.ts` `offeredOnChannel` and
  `channelDecisionMap`): (1) no `product_channels` rows at all → offered everywhere at base price;
  (2) a row for this channel → its `isOffered`/price; (3) rows only for **other** channels → **not
  offered here**. **Inconsistency:** `getChannelPrice` does not apply rule 3 (returns the base price).
- `ebay-uk` (MARKETPLACE, 'eBay UK', active) seeded by `db/migrations/0006_mean_cannonball.sql`
  (line ~33) alongside `filament-store`, `amazon-uk`, `etsy-uk`, `shopify`. Asserted in
  `modules/channels/channel.service.test.ts`. Routes: `modules/channels/channel.routes.ts`
  (`GET /channels`, `GET|PUT /products/:id/channels`).

## 7. Products, product groups, categories

- `db/schema/products.ts` `products`: `id, companyId, name varchar500, stockCode varchar100 (the
  SKU), manufacturerId, manufacturerPartNumber varchar100 (MPN), description text, expectedNextCost,
  minSellingPrice decimal (base selling price; storefront treats it as VAT-inclusive), maxSellingPrice,
  cartonSize, landedCostPence int, ean varchar50, brand varchar120, productType ('PHYSICAL'|'SERVICE'),
  requireSerialNumber, requireBatchNumber, weight decimal(10,3), length/width/height, countryOfOrigin,
  hsCode, supplierId, defaultWarehouseId, marketplaceIdentifiers jsonb {sellerSkus?, asins?, fnskus?,
  shopifyProductId?, ebayItemId?, etsyListingId?}, groupId → product_groups, colour, colourHex, slug
  (unique per company), shortDescription varchar280, longDescription, heroImageUrl varchar500,
  galleryImageUrls jsonb string[], seoTitle, seoDescription, seoKeywords, isPublished, hero,
  sortOrderInGroup, attributes jsonb Record<string,string> (e.g. {size, colour}), categoryId →
  categories (set null), imageLicenceExpiresAt, oldId, …auditTimestamps`. **No VAT column** on products.
- `productImages` (`product_images`): `id, productId, imageUrl varchar500, priority int, …`.
  `productCategoryMappings` (legacy many-to-many).
- `productGroups` (`product_groups`): `id, companyId, name varchar200, description, groupType, slug
  (unique per company), shortDescription, longDescription, heroImageUrl, galleryImageUrls, seoTitle,
  seoDescription, seoKeywords, isPublished, sortOrder, attributeAxes text[] (e.g. ['size','colour']),
  categoryHints jsonb, oldId, …`.
- `stockItems` (`stock_items`) — see §8. `pallets` legacy.
- `db/schema/reference.ts`: `categories` (`id, companyId, name, slug varchar100, parentId self-FK
  restrict, description, sortOrder default 100, isHidden, …`); `warehouses` (`name, address fields,
  isDefault`); `manufacturers`; `currencies` (§18). Taxonomy data: `modules/catalogue/taxonomy.ts`.
- `modules/storefront/sizes.ts` exports `letterSizeValue(code: string): number | null` and
  `compareSizes(a: string, b: string): number` (sort comparator).

## 8. Stock

- **Model:** one `stock_items` row = one unit (migration 0039 split multi-unit rows). Free stock =
  **count of rows** with `status = 'IN_STOCK' AND deleted_at IS NULL` (not sum of `quantity`).
  `stockItemStatusEnum = IN_STOCK, RESERVED, ALLOCATED, SOLD, RETURNED, WRITTEN_OFF, IN_TRANSIT`.
  Columns: `id, companyId, productId, serialNumber, batchId, warehouseId, location*, quantity double
  default 1, status, bookedInDate, bookedOutDate, purchaseOrderId, salesOrderId, scannedAt, scannedBy,
  reservationId → stock_reservations, value, currencyCode, …`.
- `modules/storefront/availability.ts`:
  `getVariantAvailabilityBatch(companyId: string, productIds: string[]): Promise<Map<string, VariantAvailability>>`
  where `VariantAvailability = { productId, warehouseFreeStock, supplierFreeStock, combinedFreeStock,
  stockState: 'IN_STOCK'|'AVAILABLE_FROM_SUPPLIER'|'OUT_OF_STOCK' }`. Supplier free stock = Σ over
  active mappings of `max(lastKnownStock − suppliers.stockBuffer, 0)`, only suppliers with
  `isDropshipActive`. Chunked queries. Also `getVariantAvailability(companyId, productId)`,
  `deriveStockState(w, s)`. Counts warehouse stock across **all warehouses**.
- `modules/suppliers/pick-supplier.ts`:
  `getWarehouseFreeStock(companyId, productId): Promise<number>` (IN_STOCK count);
  `decideLineFulfilment(companyId, lines: {productId, qty}[]): Promise<{ok: true; decisions: LineDecision[]} | {ok: false; reason: FulfilmentDecisionError}>`
  with `LineDecision = { productId, qty, source: 'WAREHOUSE'|'SUPPLIER', supplierId? }` and errors
  `{error:'insufficient_stock', productId, available, requested}` / `{error:'mixed_source_unsupported', productId}`
  (warehouse >0 but < qty). Also `pickSupplierForProduct(companyId, productId, qty, db?)` (priority asc,
  id asc; first with available ≥ qty) and `bestSupplierAvailable(...)`.
- `supplier_products` (`db/schema/purchasing.ts` `supplierProducts`): `id, companyId, productId
  (cascade), supplierId (restrict), supplierSku varchar200, costGbp decimal(12,2) not null,
  lastKnownStock int null, lastKnownPrice decimal, lastPolledAt timestamptz (snapshot time),
  lastPollError text, isActive, priority int default 100, …`; unique `(productId, supplierId)`.
- `suppliers`: `id, companyId, name, slug (unique), …, vatTreatment, connectorKind ('NONE','UNEEK',
  'RALAWISE','STUB'), apiBaseUrl, apiKeyEnc, apiAuthScheme, isDropshipActive bool default false,
  pollIntervalMinutes default 180, dispatchSlaMinDays default 2, dispatchSlaMaxDays default 5,
  stockBuffer int default 5, deliveryChargeGbp decimal(10,2) null, accountNumber,
  customerAccountEmail, deliveryMethodCode, rateLimitRequests, rateLimitWindowSeconds,
  minRequestIntervalMs, lastError, consecutiveFailures, showSupplierNameToCustomers, …`.

## 9. Every code path that changes free stock

Warehouse free stock (IN_STOCK row count) changes when a row enters or leaves IN_STOCK, is inserted
or deleted. Supplier free stock changes with `supplier_products.lastKnownStock/isActive`,
`suppliers.stockBuffer/isDropshipActive/deletedAt`. **No domain event is emitted for most of these**
(only inbound `goodsIn` emits `stock.replenished`), so an eBay quantity push must hook these
call sites or poll.

Warehouse:
- Reservation create: `modules/storefront/reservation.service.ts` `ReservationService.createReservation` — IN_STOCK → RESERVED (`FOR UPDATE SKIP LOCKED`).
- Reservation release: same file `releaseReservation` — RESERVED → IN_STOCK.
- Reservation expiry: same file `expireReservations(now)` — RESERVED → IN_STOCK; run by `startReservationExpiryLoop()` every 60 s **in the API process** (`server.ts`), not the worker.
- Reservation convert (storefront paid): same file `convertReservation` — RESERVED → ALLOCATED (no free-stock change, but releases reservation).
- Admin allocation: `modules/orders/order.service.ts` `allocateStock(id, companyId, warehouseId)` → `modules/products/stock-item.service.ts` `StockItemService.allocateToOrder(companyId, orderId, productId, warehouseId, qty)` — IN_STOCK → ALLOCATED (FIFO; per-row update, **not in a transaction**). Also via `modules/orders/bulk-operations.service.ts` (bulk allocate).
- Deallocation: `StockItemService.deallocateFromOrder(companyId, orderId, productId?)` — ALLOCATED → IN_STOCK; called by `OrderService.deallocateStock`, `OrderService.changeStatus` (to CANCELLED from ALLOCATED/PARTIALLY_ALLOCATED), `OrderService.delete` (soft delete).
- Line edit: `modules/orders/order-lines.service.ts` `addLine/updateLine/removeLine` → private `edit` → `releaseExcess` — ALLOCATED → IN_STOCK for units no longer needed.
- Storefront cancel: `modules/storefront/order-commit.service.ts` `OrderCommitService.cancelOrder` — ALLOCATED → IN_STOCK.
- Pre-order line swap: `modules/notification/notification.service.ts` `NotificationService.swapToWarehouse(orderId, lineId)` — IN_STOCK → ALLOCATED (route in `modules/payments/payment.routes.ts`).
- Serial scan: `modules/shipping/serial-scan.service.ts` `scan` (IN_STOCK unit → ALLOCATED, displaced unit → IN_STOCK; net zero unless no unit displaced) and `unscan`.
- GRN: `modules/purchasing/grn.service.ts` `GRNService.bookIn(purchaseOrderId, companyId, userId, input)` — inserts IN_STOCK rows (500 per insert), then `NotifyMeService.fulfilForProduct`.
- Inbound shipment goods-in: `modules/inbound/inbound.service.ts` `InboundService.goodsIn(shipmentId, receipts: {sku, qtyReceived}[])` → private `receiveIntoWarehouse(tx, sku, qty)` — inserts IN_STOCK rows; emits `stock.replenished` on 0→>0.
- Stock adjustment: `StockItemService.adjust(companyId, userId, input)` — `ADD` inserts IN_STOCK rows; remove sets IN_STOCK → WRITTEN_OFF (route `POST /stock-items/adjust`, `modules/products/stock-item.routes.ts`).
- Stocktake import: `apps/api/scripts/import-stocktake.ts` `main()` — calls the API's `/stock-items/adjust` over HTTP, so it goes through `adjust`.
- Transfer: `StockItemService.transfer` — moves IN_STOCK rows between warehouses (total unchanged; per-warehouse changes).
- Ship: `modules/shipping/ship-order.service.ts` private `commitShipment` (ALLOCATED → SOLD) and `modules/orders/invoice.service.ts` `createFromOrderInTx` / `StockItemService.markAsSold` (ALLOCATED → SOLD) — no free-stock change.
- Credit notes (`InvoiceService.createCreditNote`) do **not** return stock.
- Seed/smoke scripts: `scripts/seed-storefront.ts` (deletes + inserts stock), `scripts/smoke.ts` (deletes).

Supplier:
- Supplier poll: `workers/supplier-poll.worker.ts` `runSupplierPoll(opts)` → `pollOneSupplier` — updates `lastKnownStock`/`lastKnownPrice`/`lastPolledAt` per chunk, sets `lastKnownStock = null` on `sku_not_found`; `markSupplierFailure` sets `isDropshipActive = false` after `FAILURE_DISABLE_THRESHOLD` (5) consecutive failures.
- Admin supplier edit: `modules/suppliers/supplier-dropship.routes.ts` (PATCH supplier: stockBuffer, isDropshipActive …; mapping insert/update of `supplier_products`); `modules/purchasing/supplier.service.ts` (update / soft delete of suppliers).
- Importers: `scripts/import-uneek-products.ts`, `scripts/seed-ralawise-catalogue.ts`, `scripts/seed-demo.ts`, `scripts/bootstrap-ralawise-supplier.ts`.

## 10. Orders

- `modules/orders/order.service.ts` `class OrderService` (`private db = getDb()`, `stockService = new StockItemService()`):
  - `create(companyId: string, input: CreateOrderInput)` — generates order number, computes
    `lineTotal = qty × pricePerUnit`, `taxValue = lineTotal × taxRate/100`, `grandTotal = orderTotal +
    taxTotal + deliveryCharge` (**always adds tax on top; `taxInclusive` is stored but ignored in the
    maths**). One tx: insert order (status `CONFIRMED`), lines (`taxName 'VAT n%'`, `remainingQuantity`),
    `OrderHoldService.applyChecks(tx, …)`, emit `order.created`. Returns `getById`. Does not set
    `thirdPartyOrderId`, `salesChannelId`, `courierName`, line `fulfilmentSource`/`supplierId`.
  - `changeStatus(id, companyId, status: string)` — deallocates if cancelling an allocated order,
    sets status (+ `shippedDate` for SHIPPED). No transaction, no event, no transition rules.
  - `allocateStock(id, companyId, warehouseId)` → `{ totalAllocated, newlyAllocated, totalShortfall,
    status }`; allocation outside a tx, then a tx sets status (ALLOCATED / PARTIALLY_ALLOCATED /
    BACK_ORDERED) and emits `order.allocated` when fully allocated.
  - `deallocateStock`, `delete` (soft, CANCELLED), `update`, `list`, `getById`, `addNote`.
- `CreateOrderInput` = `createOrderSchema` (`modules/orders/order.schema.ts`): `customerId uuid,
  contactId?, invoiceAddressId?, deliveryAddressId?, warehouseId?, currencyCode (3, default GBP),
  deliveryCharge (default 0), orderDate YYYY-MM-DD, deliveryDate?, taxInclusive (default false),
  vatTreatment (default STANDARD_VAT_20), sourceChannel (default MANUAL), paymentMethod?,
  customerOrderNumber?, factoryOrderNumber?, integrationMetadata?, lines: [{productId, quantity,
  pricePerUnit, taxRate default 20}]`.
- `customer_orders` (`db/schema/orders.ts` `customerOrders`): `orderNumber, customerId, contactId,
  invoiceAddressId, deliveryAddressId, warehouseId, currencyCode default 'GBP', deliveryCharge,
  orderTotal, taxTotal, grandTotal, status orderStatusEnum (DRAFT, CONFIRMED, ALLOCATED,
  PARTIALLY_ALLOCATED, BACK_ORDERED, READY_TO_SHIP, PARTIALLY_SHIPPED, SHIPPED, INVOICED, COMPLETED,
  CANCELLED, ON_HOLD), paymentMethod, orderDate, deliveryDate, shippedDate, taxInclusive, vatTreatment,
  sourceChannel sourceChannelEnum (MANUAL, SHOPIFY, AMAZON, EBAY, ETSY, WOOCOMMERCE, CSV, API),
  salesChannelId → channels, integrationMetadata jsonb, trackingNumber, trackingLink, courierName,
  ownLabel, revenue/cogs/margin, thirdPartyOrderId varchar100 (not unique), customerOrderNumber,
  factoryOrderNumber, isProblemOrder, problemType, emailSendId, emailCampaignId, emailProcessedAt`.
  Delivery address lives in `customer_delivery_addresses` (§21).
- `order_lines`: `orderId, productId, quantity double, pricePerUnit, taxName, taxRate double,
  taxValue, lineTotal, numberShipped, remainingQuantity, thirdPartyProductId varchar100,
  fulfilmentSource ('WAREHOUSE'|'SUPPLIER') default WAREHOUSE, supplierId, …` (no companyId).
- `integrations/marketplace/marketplace.service.ts` `MarketplaceService.importOrders(companyId:
  string, userId: string, orders: MarketplaceOrder[]): Promise<MarketplaceImportResult>` — per order:
  skip if `findByReference(companyId, thirdPartyOrderId)` exists; map lines by `products.stockCode`
  then `products.ean` (unknown → `MarketplaceOrderError`, whole order refused); `resolveWarehouse` by
  name (case-insensitive); `resolveCustomer`; create delivery/invoice address rows (only if `line1`);
  `OrderService.create(... vatTreatment 'STANDARD_VAT_20' ...)`; **then, outside that tx,** sets
  `thirdPartyOrderId` and `courierName`. Errors per order collected, not thrown. Lines never get
  `thirdPartyProductId`, `fulfilmentSource: 'SUPPLIER'` or `supplierId`.
- `MarketplaceOrder` (`integrations/marketplace/marketplace.types.ts`): `thirdPartyOrderId,
  sourceChannel, customer {name, email?, phone?}, deliveryAddress: MarketplaceAddress {contactName?,
  phone?, line1?, line2?, city?, region?, postCode?, country?}, invoiceAddress?, courierName?,
  warehouseName?, orderDate, currencyCode, lines: {sku, name, quantity, pricePerUnit, taxRate,
  thirdPartyProductId?}[], deliveryCharge, taxInclusive, paymentMethod?, customerOrderNumber?, rawData?`.
  Result: `{ imported, skipped, errors: {thirdPartyOrderId, error}[], orders: {thirdPartyOrderId, orderId, orderNumber}[] }`.
- `order.paid` is emitted only by storefront `convertReservation` and pre-order payment. Consumers:
  `create-shipping-label`, `create-pick-note`, `create-supplier-orders`, `email-order-placed`.
  Marketplace imports emit only `order.created` → `create-pick-note`, `email-order-placed`.
- `modules/shipping/label-trigger.ts`: `labelWantedFor(eventType, source, labelOnAllocation)` —
  `order.paid` → `source === 'storefront'`; `order.allocated` / `order.released` → `labelOnAllocation`
  (`SHIPPING_LABEL_ON_ALLOCATION`); else false. Handler also skips orders with no warehouse lines.
- **Order-placed "email" handler** (`email-order-placed` in `modules/email/jobs/handlers.ts`) is not a
  customer email: it calls `AttributionService.processOrder(orderId)`
  (`modules/email/services/attribution.service.ts`), which **creates an `email_contacts` row for the
  customer's email** (`findOrCreateByEmail`, source 'order', default `transactional_only`), records
  interests, `contact_brands` order, the delivery phone (consent none). It has **no source-channel
  check** — an eBay buyer would become a contact. A skip would go at the top of `processOrder` (or in
  the handler) by reading `customerOrders.sourceChannel`. The customer order confirmation itself is
  sent by the storefront, not the API.
- **Dispatch email** `modules/shipping/dispatch-email.ts` `sendDispatchEmail(orderId, companyId, deps?)`
  already skips: `DISPATCH_EMAIL_CHANNELS = ['MANUAL', 'API']`, else returns `'marketplace-order'`.

## 11. Shipping, holds, credit notes

- `modules/shipping/ship-order.service.ts` `class ShipOrderService`: `readiness(orderId, companyId)`,
  `ship(orderId, companyId): Promise<ShipResult>` (needs label or own label, pick note, all warehouse
  items allocated, serials scanned), `setOwnLabel(orderId, companyId, {courierName, trackingNumber,
  trackingLink?})`, `clearOwnLabel`, `shipDropShipOrder(orderId, companyId, {courierName?,
  trackingNumber?}): Promise<DropShipShipOutcome>` (all lines SUPPLIER and every live supplier order
  SHIPPED/DELIVERED), private `commitShipment` (one tx: invoice via `createFromOrderInTx`, stock
  ALLOCATED→SOLD, order SHIPPED + `shippedDate`, `courierName`, `trackingNumber`, emit
  `order.dispatched {orderId, invoiceId, shippedDate}`; then invoice PDF). `ShipResult` includes
  `courierName, trackingNumber, invoiceId, invoiceNumber`.
- `modules/shipping/shipping-label.service.ts` `ShippingLabelService`: `requestLabel(orderId,
  companyId, {newShipment?})` (idempotent, refuses held/own-label orders), `latestForOrder`,
  `readLabelFile`. **No void/cancel label method.** Errors `ShippingLabelConflictError`,
  `ShippingLabelNotFoundError`.
- `modules/orders/order-hold.service.ts` `OrderHoldService`: `applyChecks(tx, order)`,
  `place(orderId, companyId, holderKey, reason, {tx?, userId?})`, `release(orderId, companyId,
  holderKey, {tx?, userId?}) → {released, free}` (emits `order.released` when last), `liveFor`,
  `assertFree` (throws `OrderHeldError`), `isHeld`, `liveByOrder`, `historyFor`. Module functions
  `registerOrderHoldCheck(check)`, `clearOrderHoldChecks()`, `holdReasons(holds)`, `MANUAL_HOLDER =
  'manual'`. Table `order_holds (orderId, holderKey varchar60, reason varchar300, placedBy,
  releasedAt, releasedBy)`, unique live `(orderId, holderKey) WHERE released_at IS NULL`.
  A hold blocks pick note, label and ship. Use a distinct `holderKey` (e.g. `ebay`) for eBay holds.
- Credit notes: `modules/orders/invoice.service.ts` `InvoiceService.createCreditNote(invoiceId,
  companyId, userId, {dateOfCreditNote, lines: {productId, quantity, pricePerUnit, taxRate,
  description?}[]})` (own pg client tx, posts to Luca). Route `POST /invoices/:id/credit-note`.
  Also `createFromOrder(orderId, companyId, userId, {dateOfInvoice?, dueDateOfInvoice?})`,
  `allocatePayment`. No refund-to-marketplace logic exists.

## 12. Supplier orders

- `supplierOrderStatusEnum = PENDING, PLACED, ACKNOWLEDGED, SHIPPED, DELIVERED, CANCELLED, FAILED`.
  Table `supplier_orders`: `customerOrderId, supplierId, idempotencyKey unique, requestPayload,
  supplierOrderRef, status, responsePayload, errorMessage, retryCount, nextRetryAt, shippedAt,
  trackingCarrier, trackingNumber`.
- Only **PENDING** can be cancelled (`POST /supplier-orders/:id/cancel`,
  `modules/suppliers/supplier-orders.routes.ts`); FAILED can be retried (→ PENDING); mark-shipped
  calls `ShipOrderService.shipDropShipOrder`. Placed orders cannot be cancelled here (Ralawise has
  no cancel API).
- `create-supplier-orders` handler (`worker/feature-handlers.ts`) → `queueSupplierOrders(orderId,
  companyId)` (`modules/suppliers/supplier-order-routing.ts`): skips CANCELLED orders; one PENDING
  row per distinct `order_lines.supplierId` where `fulfilmentSource = 'SUPPLIER'`;
  `idempotencyKey = sha256('supplier-order:<orderId>:<supplierId>')`; `onConflictDoNothing`.
  Triggered **only by `order.paid`**. Placer: `workers/supplier-order-placer.worker.ts`
  `runSupplierOrderPlacer()`, `isSafeToRetry(err)`.

## 13. Public webhook routes

- Auth is **per plugin**: each routes function adds `app.addHook('preHandler', requireAuth)` (JWT) or
  `apiKeyAuth([...scopes])` (`shared/middleware/api-key.ts`). There is no global auth hook, so a
  webhook plugin that adds no hook is public.
- Raw body is kept with a **scoped content-type parser** inside the encapsulated plugin:
  - SendGrid `sendgridWebhookRoutes` (`modules/messaging/messaging.routes.ts`):
    `app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body))`,
    then `JSON.parse(raw)` after ECDSA verification; `POST /webhooks/sendgrid`.
  - Twilio `twilioWebhookRoutes` (`modules/messaging/twilio.routes.ts`): form-urlencoded → `URLSearchParams`; `POST /webhooks/twilio`.
  - Mollie `mollieWebhookRoutes` (`modules/payments/payment.routes.ts`): form-urlencoded →
    `Object.fromEntries(...)`; `POST /webhooks/mollie`; ACKs 200 immediately and normalises async.
- Registration in `app.ts` `buildApp()`: Mollie at prefix `/api/v1` only; SendGrid and Twilio at
  **both** `/api/v1` and `/api` (so `/api/v1/webhooks/x` and `/api/webhooks/x`). `onRoute` hook
  `recordRoute` feeds the MCP catalogue; `/api/v1/webhooks/*` is in the connector's DENIED list.
- `buildApp()` is the app factory used by route tests (`await buildApp()` then `app.inject`).

## 14. Operator alert emails and the digest

- No shared "alert operator" helper. Pattern: `getSendGrid().send({ to, category: 'transactional',
  subject, html, idempotencyKey })` from `integrations/sendgrid/sendgrid.ts` (fake in test / no key).
  Examples: `notifyFailure(row, supplier, reason, opts)` in `workers/supplier-order-placer.worker.ts`
  (to `SUPPLIER_ORDER_ALERT_EMAIL`, try/catch so a lost alert never breaks the batch, `opts.onFailureNotify`
  test seam) and `MaintenanceService.deliverabilityCheck` in `modules/email/services/maintenance.service.ts`
  (`EMAIL_ALERT_EMAIL || SUPPLIER_ORDER_ALERT_EMAIL`, also writes an `email_alerts` row).
- Digest: `modules/digest/digest.service.ts` `DigestService.buildDigest(nowMs = Date.now()):
  Promise<DigestPayload>`; `DigestPayload` is a flat interface (`date, queue, autoSent, failedDrafts,
  expiredDrafts, openEscalations, paymentWindow, llmSpend, upcomingRenewals, marketingSegments,
  jobFailures`). **To add a block:** add a field to `DigestPayload` and compute it in `buildDigest`
  (there is no block registry). Route `GET /api/v1/admin/digest` (`digest.routes.ts`); the
  `agent-digest` cron (07:00 UTC) only **logs** the payload — it is not emailed. Web page
  `apps/web/src/routes/_authed/digest/`, `features/digest/`. Test: `digest.service.test.ts`.

## 15. Admin route conventions

- A module exports `export async function xRoutes(app: FastifyInstance) { app.addHook('preHandler',
  requireAuth); app.get('/path', async (request, reply) => …) }` and `app.ts` registers it with
  `await app.register(xRoutes, { prefix: '/api/v1' })`.
- `requireAuth` / `getAuthUser(request): JwtPayload {userId, companyId, email, roles}` from
  `shared/middleware/auth.ts` (companyId overwritten with the singleton).
- Validation: zod `schema.parse(request.body/params/query)` (a thrown `ZodError` becomes 400
  `{success:false, error:'Validation Error', details}` via `shared/middleware/error-handler.ts`) or
  `safeParse` + `reply.status(400).send({ success: false, error, issues })`.
- Responses: `{ success: true, data }`; errors `{ success: false, error }`; paginated lists add
  `total, page, pageSize, totalPages` (`shared/utils/pagination.ts` `paginationSchema`).
- Small example to copy: `modules/channels/channel.routes.ts` (CRUD + zod) or
  `modules/digest/digest.routes.ts` (one GET).

## 16. Admin app (apps/web)

- Vite + React 19 + **TanStack Router (file-based)** — `vite.config.ts` uses `TanStackRouterVite({
  routesDirectory: 'src/routes', generatedRouteTree: 'src/routeTree.gen.ts' })`; routes are
  `createFileRoute('/_authed/…')({ component })`. `src/routes/_authed/route.tsx` guards (`beforeLoad`
  → `redirect({ to: '/login' })` without a token). TanStack Query for data, react-hook-form + zod,
  Radix-based UI in `src/components/ui/` (button, card, dialog, select, tabs, badge, input, label,
  textarea, sheet, skeleton, toast, alert-dialog, checkbox, dropdown-menu), `@/` alias → `src/`.
- Navigation: items in `src/components/layout/sidebar.tsx` (`{ label, to, icon }` list, e.g.
  `{ label: 'Integrations', to: '/integrations', icon: Layers }`); `src/lib/nav-sections.ts`
  (`sectionKey`, `parseHiddenSections`, `visibleNavItems`, `hiddenSectionsFromEnv` from
  `VITE_HIDDEN_SECTIONS`).
- API client `src/lib/api-client.ts`: `apiFetch<T>(path, { method, body, searchParams })` (base
  `VITE_API_BASE_URL` default `http://localhost:8080/api/v1`, adds bearer token, unwraps envelope),
  `ApiError`, `PaginatedResult<T>`. Types in `src/lib/api-types.ts`. Hooks live in
  `src/features/<area>/use-*.ts` (e.g. `features/channels/use-channels.ts`).
- Components: `components/data-table/data-table.tsx` (`DataTable<T>({columns, data, onRowClick,
  emptyMessage})`, `Pagination`), `components/forms/form-field.tsx` (`Field`), `money-input.tsx`,
  `entity-combobox.tsx`, `entity-pickers.tsx`, `components/empty-state.tsx`, `confirm-dialog.tsx`.
- Pages: Integrations `routes/_authed/integrations/{index,marketplace,csv,bulk}.tsx`
  (marketplace page has Shopify / eBay / Etsy tabs using `useMarketplaceImport` from
  `features/integrations/use-integrations.ts`); products `routes/_authed/products/{index,$id,new,import}.tsx`
  (+ `features/products/product-tabs.tsx`, `features/channels/channels-tab.tsx`); groups
  `routes/_authed/product-groups/{index,$id,new}.tsx`; orders `routes/_authed/orders/{index,$id,new}.tsx`
  (+ `features/orders/*`, e.g. `order-hold-panel.tsx`, `shipping-label-card.tsx`); settings
  `routes/_authed/settings/index.tsx` (Claude connector panel); supplier orders
  `routes/_authed/supplier-orders/`.
- Tests: Vitest + jsdom + Testing Library + **msw** (`apps/web/vitest.config.ts`, setup
  `src/test/setup.ts`, `src/test/mocks/{server,handlers}.ts`, `src/test/utils.tsx`
  `renderWithQueryClient`, `makeQueryClient`). Example: `src/features/products/storefront-tab.test.tsx`
  (mocks `@tanstack/react-router` `Link`, `server.use(http.get(...))`), `features/integrations/use-integrations.test.ts`.

## 17. The Claude connector

- `modules/mcp/tools.ts`: `interface AdminTool { name; description; input: z.ZodRawShape; call:
  (args, ctx: AdminContext) => ApiCall | { local: unknown } }`; `export const ADMIN_TOOLS: AdminTool[]`.
  Example:
  ```ts
  {
    name: 'admin_allocate_order',
    description: "Allocates stock to an order's lines from a warehouse.",
    input: { id: id('order'), ...allocateStockSchema.shape },
    call: (a) => ({ method: 'POST', path: `/orders/${enc(a.id)}/allocate`, body: without(a, 'id') }),
  },
  ```
  Helpers in the file: `id(what)`, `date`, `enc`, `without(args, ...keys)`, `GL` text.
- Calls run in-process via `app.inject` as the key's user (`modules/mcp/dispatch.ts`); any `/api/v1`
  route is reachable through `admin_get` / `admin_request` unless denied in `modules/mcp/catalogue.ts`
  (`DENIED`: `/auth`, `/admin/api-keys`, `/storefront`, `/order-feed`, `/webhooks`, `/unsubscribe`;
  campaign approve without `email:approve`).
- Doc: `docs/MCP-CONNECTOR.md`, tool table rows formatted `` | `admin_x` | `args` | what | ``.
- Test `modules/mcp/mcp-connector.test.ts` → `describe('the docs')` reads `../../docs/MCP-CONNECTOR.md`,
  extracts `/^\| \`(admin_[a-z_]+)\` \|/gm` and asserts the sorted list **equals** `ADMIN_TOOLS` names.
  Every new named tool must be added to the doc table (and vice versa).

## 18. VAT on orders

- `vatTreatmentEnum = STANDARD_VAT_20, REDUCED_VAT_5, ZERO_RATED, EXEMPT, OUTSIDE_SCOPE,
  REVERSE_CHARGE, POSTPONED_VAT` on `customer_orders.vatTreatment` (default STANDARD_VAT_20),
  `invoices`, `customers`, `suppliers`. TS enum `VatTreatment` in `packages/shared-types/src/index.ts`.
- Lines carry `taxName` (e.g. 'VAT 20%'), `taxRate` (number), `taxValue`, `lineTotal`. No per-line tax code.
- Two conventions coexist: **storefront orders store VAT-inclusive** `pricePerUnit`/`lineTotal` with
  `taxValue = gross − round(gross/1.2)` (`taxOfGrossPence`, `splitGrossPrice` in
  `modules/storefront/order-commit.service.ts`, private) and `grandTotal = goods + delivery`;
  **admin/`OrderService.create` orders store ex-VAT** and add tax on top. `modules/orders/invoice-figures.ts`
  infers which from the totals' arithmetic (`taxInclusive` is not reliable).
- `integrations/luca/luca-tax-map.ts`: `vatTreatmentToLucaTaxCode(t)`, `vatTreatmentToRate(t)` (20/5/0).
- `currencies` (`db/schema/reference.ts`): `id, code varchar3 unique, name, symbol, exchangeRateToBase
  decimal(18,8) default 1, …`. `customer_orders.currencyCode` is free varchar(3) (no FK).

## 19. Existing eBay code

- `integrations/marketplace/ebay.connector.ts` `class EbayConnector { constructor(config:
  MarketplaceConnectorConfig) /* needs accessToken */; fetchOrders(createdFrom?: string):
  Promise<MarketplaceOrder[]> }` — one page (`limit=50`) of
  `https://api.ebay.com/sell/fulfillment/v1/order` (production hard-coded), filter by creation date
  or `orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}`; `normalise` maps shipTo → customer/address,
  `deliveryCharge` from `pricingSummary.deliveryCost`, `taxInclusive: true`, `taxRate: 20`,
  `pricePerUnit = lineItemCost / quantity` (VAT-inclusive), `sku ?? legacyItemId`.
- **Bug to be aware of:** fed through `MarketplaceService.importOrders` → `OrderService.create`, the
  VAT-inclusive price gets 20% added again (create ignores `taxInclusive`).
- Used by `modules/orders/integration.routes.ts` `POST /api/v1/import/marketplace` (zod `channel:
  'SHOPIFY'|'EBAY'|'ETSY'`, `accessToken`, `sinceId` passed as `createdFrom`). Web: eBay tab
  (`EbayPanel`) in `apps/web/src/routes/_authed/integrations/marketplace.tsx`, hook in
  `features/integrations/use-integrations.ts`, type in `src/lib/api-types.ts`.
- Tests: **none** reference `EbayConnector`; only `channel.service.test.ts` checks the `ebay-uk` slug.

## 20. Test conventions

- API: co-located `*.test.ts`, `import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'`.
  DB tests **do not skip** when no database is configured — they connect to the URL from
  `test/setup.ts` and fail if it is unreachable. (Only `public.browser.test.ts` uses `describe.skipIf`.)
- Isolation by a fixed throwaway `COMPANY_ID` per file (e.g. `'66666666-6666-4666-8666-666666666666'`)
  with explicit cleanup in `beforeAll`/`afterAll`; route tests using API keys use
  `getSingletonCompanyId()`. Close with `closeDatabase()` (`config/database.ts` exports `getPool`,
  `getDb`, `closeDatabase`).
- Fixtures: `apps/api/test/fixtures/stock.ts` — `seedStockFor(companyId, stockCount, {productName?})
  → { companyId, warehouseId, productId, stockItemIds }`, `wipeCompany(companyId)`,
  `countStockByStatus(companyId, productId) → {IN_STOCK, RESERVED, ALLOCATED}`. Others insert rows directly (`db.insert(customers).values({companyId,
  name, email})`, `products {companyId, name, stockCode}`, `warehouses {companyId, name}`) and create
  orders with `new OrderService().create(COMPANY_ID, {...})`.
- Route tests: `const app = await buildApp()` (`app.ts`), `app.jwt.sign({ userId, companyId, email,
  roles: ['admin'] })`, `app.inject({ method, url: '/api/v1/...', headers: { authorization:
  \`Bearer ${jwt}\` }, payload })`; API keys via `POST /api/v1/admin/api-keys`. Example:
  `modules/orders/order-feed.routes.test.ts`. CLI token: `apps/api/generate-test-token.ts`.
- Fakes: `setMollieForTests`, `setSendGridForTests(new FakeSendGrid())`, OpenRouter fake; worker
  handler tests use `setHandler` / `resetHandlersForTests`; dispatcher test seam `onAfterEnqueue`.
- Fake timers: `vi.useFakeTimers({ toFake: ['Date'] })` (`modules/email/templates/templates.test.ts`),
  `vi.useFakeTimers()` (`modules/email/harness.test.ts`). Services often take `now` / `deps.now`
  parameters instead (e.g. `expireReservations(now)`, `ShipOrderService` `deps.now`).

## 21. Customers

- `customers` (`db/schema/customers.ts`): `id, companyId, name varchar200, shortName, typeId, email
  varchar100, creditLimit, creditCurrencyCode, creditTermDays, taxRatePercent, vatTreatment,
  vatRegistrationNumber, companyRegistrationNumber, countryCode, defaultRevenueAccountCode,
  warehouseId, contactId → email_contacts (set null), oldId, …`. **No marketing consent columns** —
  consent lives on `email_contacts.marketing_status` (`email_marketing_status`: `all`,
  `transactional_only`, `never`), changed only via `ContactsService.setMarketingStatus` (trigger-guarded).
- `customer_delivery_addresses`: `customerId, contactName varchar100, line1, line2, city, region,
  postCode, country varchar50, phone varchar50, isDefault`. `customer_invoice_addresses` similar.
  `customer_contacts`: `customerId, name, jobTitle, officePhone, mobile, email, …`.
- Matching in `MarketplaceService.resolveCustomer`: if `customer.email`, `CustomerService.getByEmail(email,
  companyId)` (exact, case-sensitive `eq`, not deleted); else/none → `CustomerService.create(companyId,
  { name: name || 'Unknown Customer', email, vatTreatment: 'STANDARD_VAT_20' })` (create throws if the
  email is taken). With no email, every order creates a new customer. A new address row is inserted
  for every order.

---

## Surprises / gaps for the builder

1. `OrderService.create` always adds tax on top; eBay prices are VAT-inclusive, so eBay orders must
   not go through it unchanged (or the maths must honour `taxInclusive`).
2. Marketplace imports emit `order.created`, never `order.paid`: no label (unless
   `SHIPPING_LABEL_ON_ALLOCATION`), and **no supplier orders** — lines are always WAREHOUSE with no
   `supplierId`, so drop-ship SKUs sold on eBay would not reach the supplier.
3. `importOrders` writes `thirdPartyOrderId` after the create transaction, and the column is not
   unique: a crash between the two, or two concurrent imports, can double-import.
4. No event fires for most stock changes (§9) and no `order.cancelled` from admin cancels; an eBay
   quantity sync needs explicit hooks or a periodic reconcile.
5. `getChannelPrice` and the storefront offered rule disagree on products with rows only for other channels.
6. `email-order-placed` makes every order's customer an email contact, regardless of channel.
7. No label void, no marketplace refund, and only PENDING supplier orders can be cancelled.
8. The digest has no block registry and is not emailed; reservation expiry runs in the API process.


## Baseline (section 0, before any eBay change)

Run on the untouched branch (`9e4ae3f`) with Postgres 16 as a system service and the
`filament_test` database freshly migrated. `npm run gate` stops at the first failing task, so the
baseline was taken with `turbo run typecheck lint:ts test ... --continue`:

- `@smmta/shared-types`: typecheck and tests pass.
- `@smmta/worker`: typecheck passes.
- `@smmta/api` typecheck: **fails before any change**, 6 errors, all in
  `src/modules/agent/classifier.service.test.ts` (lines 231, 258, 282: TS2352 and TS2493 on mock
  call tuples). Not ours to fix; the list must not grow.
- `@smmta/api` tests: **1556 passed, 6 failed** (142 files: 140 passed, 2 failed). Failing today:
  - `src/modules/agent/agent.service.test.ts` > happy path — search → quote → add, priced by the engine > builds a basket whose price came only from the pricing engine
  - `src/modules/agent/agent.service.test.ts` > out-of-stock → inbound offer flow > add_to_basket on a warehouse-empty SKU returns INSUFFICIENT_STOCK
  - `src/modules/agent/agent.service.test.ts` > spend cap > winds down gracefully when today's spend is over the cap
  - `src/modules/agent/agent.service.test.ts` > anonymous session > get_customer_interests returns LOGIN_REQUIRED without a user
  - `src/modules/marketing/marketing.service.test.ts` > segmentation gates > composes only for consented, unsuppressed, uncapped offer-watchers
  - `src/modules/marketing/marketing.service.test.ts` > segmentation gates > composes at most once per night for a user in two segments

  All of these come from the shared OpenRouter daily spend cap (`SpendCapExceededError`): a test
  logs spend near the cap into `llm_log`, and every OpenRouter-using test that runs after it in
  the same UTC day fails. Which tests fail therefore depends on file order. A second baseline run
  failed 12, adding these to the list above (all the same cause):
  - `src/modules/agent/agent.service.test.ts` > tool schemas — structural anti-injection (§14.1) > no tool accepts a user / session / basket identifier
  - `src/modules/approval/approval.service.test.ts` > graduation + auto-send toggle > computes the approved-unedited rate and the toggle flips compose behaviour
  - `src/modules/messaging/messaging.test.ts` > compose > writes a draft from a template and emits draft.created
  - `src/modules/notification/notification.service.test.ts` > ETA-slip reaction > notifies affected pre-order customers once (idempotent), respecting the threshold
  - `src/modules/notification/notification.service.test.ts` > back-in-stock fanout > composes for every active restock watcher and clears the flags
  - `src/modules/subscriptions/subscription.service.test.ts` > dunning ladder > retries at day 1/3/5 then pauses; recovers if a retry succeeds

  **The baseline is this set of 12.** A section passes when every failure is in it and fails for
  `SpendCapExceededError`.
- No test is skipped today.

Two more pieces of test-database state leak between runs on the same day and are cleared before
each gate in this build (they are environment hygiene, not code changes): today's rows in
`llm_log` (the OpenRouter spend cap) and the `email_rate_limit` token buckets, which tests drive
with a frozen clock so they never refill (`sms.test.ts` fails on the second run otherwise).
Turbo also passes no `JWT_SECRET` to tests, so tests that encrypt set `ENCRYPTION_KEY` themselves.

**Order-dependent tests (found in section 4).** Vitest orders files by its cached results
(previously failing files first), so adding test files changes the order, and several existing
tests depend on what ran before them on the same database:
- `pricing_rules`: seven test files each insert the company's single pricing row with
  `onConflictDoNothing` and never delete it, so the first to run sets the bands for all
  (pricing, preorder, pools, interest, inbound, notification and agent tests).
- `llm_log` (the OpenRouter daily spend cap), `email_sends` over the last 7 days (the
  deliverability check), unprocessed `domain_events` and contact counts accumulate across runs.

So from section 4 on, a section's gate passes when: the typecheck errors are the baseline's 6;
**every eBay test passes in the full run**; and every other failing test is either in the
baseline list or passes when its file is run alone on a freshly created and migrated test
database (each such check is recorded in the build log). The test database is recreated before
each gate.

Because `npm run gate` exits on the baseline typecheck failure, each section's gate is judged by
running the same three workspaces with `--continue` and comparing against this list.

## Reference documents (section 0)

Downloaded into `docs/ebay/reference/` from developer.ebay.com on 7 December 2026:

| API | File |
| --- | --- |
| Inventory | `sell_inventory_v1_oas3.json` |
| Fulfillment | `sell_fulfillment_v1_oas3.json` |
| Account v1 | `sell_account_v1_oas3.json` |
| Account v2 | `sell_account_v2_oas3.json` |
| Notification | `commerce_notification_v1_oas3.json` |
| Taxonomy | `commerce_taxonomy_v1_oas3.json` |
| Metadata | `sell_metadata_v1_oas3.json` |
| Media | `commerce_media_v1_beta_oas3.json` |
| GraphQL (Cancellation API and every other eBay GraphQL API; one combined schema) | `eBay_Graph.graphqls` |
| Notification topic payloads | `ORDER_CONFIRMATION.yaml`, `ORDER_CANCELLATION_ACTIVITY.yaml`, `ORDER_RETURN_ACTIVITY.yaml`, `ORDER_INQUIRY_ACTIVITY.yaml`, `AUTHORIZATION_REVOCATION.yaml`, `MARKETPLACE_ACCOUNT_DELETION.yaml` |

All were obtained, so decision B25's fallback is not needed. Two facts are still not stated in
them and are marked `// UNVERIFIED` in the code: the GraphQL endpoint host, and the header eBay
sends with a 429. eBay's GraphQL pages list `sandboxEnabled: false` for every Cancellation
operation, so that API cannot be tried in the sandbox.
