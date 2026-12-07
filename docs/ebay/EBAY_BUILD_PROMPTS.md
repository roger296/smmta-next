# CleverDeals eBay Integration — Claude Code build runbook

Lights-out build prompts for Claude Code (Opus 5.5). Companion to `SPEC.md` (the full specification). Written 7 December 2026 against `main` at commit `29793ae`.

This file is executed by Claude Code with no human input, either as one session from top to bottom or as one fresh session per section. Every decision the spec left open is resolved below with a default, every section ends with tests, a fix loop and a bug-fix pass, and anything that cannot be resolved is logged rather than asked.

It follows the same shape as `docs/email/EMAIL_MARKETING_BUILD_PROMPTS.md`, which built the email system this way.

---

## Part A — For Roger: how to run this

### A1. Put the files in the repo

```
docs/ebay/SPEC.md                 (the specification)
docs/ebay/EBAY_BUILD_PROMPTS.md   (this file)
docs/ebay/SECTION_PROMPT.md       (the one-section prompt, read by the loop in A5)
```

Commit all three to `main` before starting, so the build branch contains them.

### A2. Prepare the machine the build runs on

The build needs what `README-BUILD.md` already describes, and nothing from eBay:

- Node 22 or later and npm 11.9.0.
- Docker, with Postgres up and the test database created and migrated:

```bash
docker compose up -d postgres
docker compose exec postgres psql -U smmta -d smmta_next -c 'CREATE DATABASE filament_test;'   # skip if it exists
npm install
DATABASE_URL=postgresql://smmta:smmta@localhost:5432/filament_test npm run db:migrate -w @smmta/api
npm run gate
```

  `apps/api/.env` should carry `TEST_DATABASE_URL` pointing at the same database, as `README-BUILD.md` describes, so tests never touch development data.

- Native git. Run Claude Code from a normal clone on a local disk, not from a repository reached through a network or cross-OS mount; git state has been corrupted that way before.
- Use a development clone, not the production host, and keep production credentials out of its environment. The run executes shell commands without asking.
- Internet access to `developer.ebay.com` is useful (section 0 downloads eBay's API definitions) but not required.

### A3. eBay sandbox credentials (optional for the build)

Every test in this runbook runs against an in-memory fake eBay, so the build completes with no eBay account at all. If you want the sandbox smoke test in section 11 to run as well, create a sandbox keyset at developer.ebay.com and add these to `apps/api/.env` on the build machine:

```
EBAY_ENV=sandbox
EBAY_CLIENT_ID=                  # sandbox App ID
EBAY_CLIENT_SECRET=              # sandbox Cert ID
EBAY_RU_NAME=                    # sandbox redirect URL name
EBAY_SANDBOX_REFRESH_TOKEN=      # a sandbox seller's refresh token, if you have one
```

Without them the smoke test is skipped and listed in `docs/ebay/BLOCKERS.md` as a step for you.

### A4. Switches, so nothing reaches eBay by accident

The build adds these to `.env.example`, all off. It never turns any of them on.

| Setting | Values | Effect |
| --- | --- | --- |
| `EBAY_ENV` | `sandbox` (default), `production` | Which eBay the client talks to |
| `EBAY_LISTING_MODE` | empty (default), `dry-run`, `live` | Empty: the listing jobs refuse to run. Dry-run: everything except the call, logged. Live: real listings |
| `EBAY_STOCK_PUSH_ENABLED` | `false` (default), `true` | Quantity and price updates |
| `EBAY_ORDER_IMPORT_ENABLED` | `false` (default), `true` | Webhook processing and the order poll |
| `EBAY_FULFILMENT_PUSH_ENABLED` | `false` (default), `true` | Tracking upload |
| `EBAY_CANCEL_AUTO_APPROVE` | `false` (default), `true` | Automatic approval of early cancellation requests |
| Pause, in the admin | off, on | Stops every outbound change at once; order import carries on |

Only a person sets `EBAY_ENV=production` or `EBAY_LISTING_MODE=live`. Section 12 writes the checklist for doing so.

### A5. Start the run

There are three ways. All are resumable: the build log records each finished section, and a rerun starts at the first one not done.

**A cloud session.** Push the three files to `main`, open claude.ai/code on this repository with Opus 5.5 and the auto permission mode, and paste the cloud kickoff prompt from Part C3. It replaces A2, because a cloud VM starts with nothing running. To let section 0 download eBay's API definitions, add `developer.ebay.com` and `www.developer.ebay.com` to the environment's allowed domains first.

**One local session.** Open Claude Code at the repository root with Opus 5.5 selected and paste the kickoff prompt from Part C1. If the session hits its context limit, start a new one and paste the same prompt.

**One local session per section.** Each section gets a fresh context, and a failed section stops the chain. Run this with bash from the repository root. The loop has been run only against a stand-in for the `claude` command; read it before using it.

```bash
for n in $(seq 0 12); do
  prompt=$(sed "s/{N}/$n/g" docs/ebay/SECTION_PROMPT.md)
  claude -p "$prompt" --model claude-opus-5-5 --permission-mode auto --permission-prompts none \
    > ".tmp-ebay-section-$n.log" 2>&1
  if ! grep -Eq "^## Section $n - .* - DONE" docs/ebay/BUILD_LOG.md 2>/dev/null; then
    echo "Section $n did not finish. See .tmp-ebay-section-$n.log and docs/ebay/BLOCKERS.md"
    break
  fi
done
```

- `--permission-mode auto` has a classifier review each action; `--permission-prompts none` denies anything that would otherwise wait for a person, and needs Claude Code v2.1.259 or later. If auto mode is not available on your plan, use `--permission-mode acceptEdits --allowedTools "Read,Edit,Bash"` instead, which approves every shell command without review.
- `claude-opus-5-5` is the model's API name. If your CLI rejects it, pick Opus 5.5 with whatever name `/model` lists.
- The `.tmp-*` log files are already git-ignored at the repository root.
- To rerun one section, delete its `DONE` entry from `docs/ebay/BUILD_LOG.md` and run that iteration again.

### A6. What you get back

- Branch `feat/ebay-integration`, with at least one commit per section. Nothing is merged, tagged or deployed.
- `docs/ebay/BUILD_LOG.md`: what was built and tested, per section.
- `docs/ebay/BLOCKERS.md`: anything the run could not resolve, what it did instead, and what you need to do.
- `docs/ebay/CONTEXT.md`: what the run found in the codebase, with the test baseline.
- `docs/ebay/IDEAS.md`: improvements it noticed and deliberately did not build.
- `docs/ebay/HANDOVER.md`: sandbox checks, the production pilot checklist, and how to switch on.

---

## Part B — Decisions resolved for lights-out execution

These replace the "Open questions" list at the end of `SPEC.md`. Claude Code applies them without asking. Change any of them here before starting the run if you disagree.

| # | Decision | Default applied |
| --- | --- | --- |
| 1 | Listing API | **Inventory API (REST).** The GraphQL Listing API is not used. Decided by Roger, 7 December 2026. |
| 2 | What may be listed | **Explicit scope, opt-in.** Any product from any store can be included or excluded at seven levels; nothing is listed until a scope entry includes it. The "no `product_channels` row means offered everywhere" rule does not apply to eBay listing. Decided by Roger. |
| 3 | Delivery costs | **One admin page, two tables**: warehouse costs by weight band, and one cost per order for each drop-ship supplier. Supplier rows are prefilled from `suppliers.delivery_charge_gbp` and then stored separately; the build never writes to that column. Decided by Roger. |
| 4 | Images | **No licence check.** A product needs one image at a public HTTPS address. `image_licence_expires_at` is ignored for eBay. Decided by Roger. |
| 5 | Sites | **eBay UK only.** No second site is built, but every structure in SPEC § Other eBay sites, "Built now", is. Decided by Roger. |
| 6 | "Price less than £50" | Applies to **both** default rules, measured on the VAT-inclusive `ebay-uk` channel price. The two rules are seeded as editable rows. |
| 7 | eBay price | `ChannelService.getChannelPrice()` for the `ebay-uk` channel, unchanged. No fee uplift. The margin-floor readiness check is built but inactive while the channel's `min_margin_percent` setting is empty. |
| 8 | Quantity defaults | Quantity cap 10. Channel buffer 0 for warehouse stock, 2 for drop-ship. Supplier snapshot must be under 12 hours old to list. A listing out of stock for 30 days is ended. All editable settings on the channel. |
| 9 | Cancellation approval | Logic built and tested for both settings; `EBAY_CANCEL_AUTO_APPROVE` ships `false`, so every request is held for a person until Roger turns it on. |
| 10 | VAT rate on eBay order lines | One function, `vatRateFor(product, channel)`, returns 20 unless the product's category is in the channel setting `zero_rated_category_ids` (empty by default), in which case 0. No new column on `products`. Logged as a blocker for Roger to fill the list or choose a better source. |
| 11 | Returns and payment policies | Not created by code. The Connection screen lists the seller's existing policies from eBay and stores the chosen IDs on the channel. Fulfilment (postage) policies are created by the Delivery costs page. |
| 12 | Dispatch time | Warehouse: channel setting `warehouse_handling_days`, default 1. Drop-ship: the supplier's `dispatch_sla_max_days`. |
| 13 | Webhook address | Route `POST /api/webhooks/ebay` (and the `/api/v1/webhooks/ebay` alias if the other webhooks have one). The public address comes from `EBAY_WEBHOOK_PUBLIC_URL`; nothing is hard-coded. |
| 14 | Overseas buyers | No code path blocks them. An order whose delivery country is not the channel's home country, or which eBay marks as shipped through its international hub, is imported normally and given an order note saying so. |
| 15 | SKU | The eBay SKU for the UK site is `products.stock_code`. A product with no stock code, a duplicate one, or one longer than 50 characters is Not ready. The site profile carries an optional suffix, empty for the UK. |
| 16 | Listing content | Title: the group or product name, cut at a word boundary to 80 characters. Description: the long description as sanitised HTML. Condition: new. No LLM is called anywhere in this build. |
| 17 | Category mapping | Manual, in the admin, with eBay's suggestions shown. Nothing is mapped automatically. An unmapped category makes its products Not ready. |
| 18 | Variation cap | 250 per listing, held in the site profile so it can be changed. A larger group is split by colour into several listings, deterministically. |
| 19 | Combined postage | Off. No code touches eBay's combined postage settings. |
| 20 | Customer emails for eBay orders | The order-placed and dispatch emails are **not** sent for orders whose source channel is eBay. eBay notifies the buyer itself. Storefront orders are unaffected. |
| 21 | eBay buyers and marketing | Never added to marketing lists, audiences or analytics. Phone and email from an eBay order are stored for delivery only, with consent `none`. |
| 22 | Customer matching | By eBay username, stored in `customers.marketplace_usernames`; then by email; otherwise a new customer. |
| 23 | Labels and pick notes | Existing rules, unchanged. An eBay order emits `order.paid` with source `ebay`, which does not buy a label by itself; `SHIPPING_LABEL_ON_ALLOCATION` decides as it does today. |
| 24 | Old eBay connector | `integrations/marketplace/ebay.connector.ts`, the `EBAY` branch of `/import/marketplace` and the eBay tab of the Marketplace import page are removed in section 7, not before. Shopify and Etsy are left exactly as they are. |
| 25 | eBay API shapes | Taken from eBay's own OpenAPI documents, downloaded in section 0 into `docs/ebay/reference/`. If they cannot be downloaded, types are written from `SPEC.md` and general knowledge, every such type is marked `// UNVERIFIED`, and a blocker is logged. |
| 26 | Cancellation API | GraphQL, using the operation names in `SPEC.md`. It is treated as unverified until the sandbox smoke test: any schema or transport error on approve, decline or create falls back to holding the order and alerting. |
| 27 | Sandbox | Never required. All tests use the fake. The sandbox smoke script runs only when the variables in A3 are present. |
| 28 | Improvements in SPEC § Suggested improvements, "Worth adding" | **Out of scope**, all ten. Anything noticed goes in `docs/ebay/IDEAS.md`. The channel-keyed tables and the gateway interface are the only concession to item 9. |
| 29 | Returns and refunds | Out of scope (SPEC calls it phase 2). `ORDER_RETURN_ACTIVITY` and `ORDER_INQUIRY_ACTIVITY` notifications are stored in the inbox, add an order note, raise an alert and do nothing else. |
| 30 | Account-deletion notices | Stored. The buyer's entry in `marketplace_usernames` is flagged. A nightly step anonymises a flagged customer once their newest order is older than `EBAY_DELETION_RETENTION_DAYS` (default 2190). |
| 31 | Git | Work on `feat/ebay-integration`. Push the branch at the end of each section only if `git push` succeeds without prompting; otherwise leave it local and say so in the build log. Never merge, tag, deploy, or open a pull request against anything but `main`. |
| 32 | Databases | Migrations are generated with drizzle-kit and applied only to the test database and the local development database. Never to anything else. |

---

## Part C — Prompts (paste into Claude Code)

### C1. Kickoff prompt: the whole build in one session

```
You are building the CleverDeals eBay integration inside this repository, working alone with no human available to answer questions.

Read these three files completely before doing anything else:
- CLAUDE.md — how this codebase works
- docs/ebay/SPEC.md — the specification
- docs/ebay/EBAY_BUILD_PROMPTS.md — the runbook you are executing

Then execute Part D (global rules) and Part E (sections 0 to 12) of the runbook in order, one section at a time, from start to finish. Do not stop between sections to ask whether to continue. Do not ask any questions at any point; where something is ambiguous, apply the defaults in Part B, otherwise choose the option that is safest for stock, orders and the eBay seller account, record the choice in docs/ebay/BUILD_LOG.md, and carry on.

Before starting, read docs/ebay/BUILD_LOG.md if it exists. Skip any section it marks as DONE and resume at the first section not marked done.

Finish by writing docs/ebay/HANDOVER.md as described in section 12.
```

### C2. Section prompt: one section in one session

This prompt is saved as `docs/ebay/SECTION_PROMPT.md`. Replace `{N}` with the section number; the loop in A5 does this for you. If you change the wording, change it in that file.

```
You are building the CleverDeals eBay integration inside this repository, working alone with no human available to answer questions.

Read these files completely before doing anything else:
- CLAUDE.md: how this codebase works
- docs/ebay/SPEC.md: the specification
- docs/ebay/EBAY_BUILD_PROMPTS.md: the runbook you are executing
- docs/ebay/CONTEXT.md, docs/ebay/BUILD_LOG.md and docs/ebay/BLOCKERS.md, if they exist: what earlier sections found, built and could not resolve

Then execute Part D (global rules) and Section {N} of Part E of the runbook, and nothing else. If docs/ebay/BUILD_LOG.md already marks Section {N} as DONE, say so and stop. If an earlier section is not marked DONE, do not start: append a line to docs/ebay/BLOCKERS.md saying which section is missing, and stop.

Do not ask any questions at any point. Where something is ambiguous, apply the defaults in Part B; otherwise choose the option that is safest for stock, orders and the eBay seller account, record the choice in docs/ebay/BUILD_LOG.md, and carry on. Stop when Section {N} is marked DONE in docs/ebay/BUILD_LOG.md and committed.
```

### C3. Cloud kickoff prompt: the whole build in one cloud session

A cloud VM is cloned fresh from GitHub with no database running and no credentials, so this prompt carries the setup that A2 asks Roger to do on a local machine.

```
You are building the CleverDeals eBay integration inside this repository, working alone in a cloud session with no human available to answer questions.

ENVIRONMENT SETUP (do this first, and again whenever you find the database is not reachable, because this VM can be paused and its services stopped):
1. Check Node is version 22 or later and run `npm ci`.
2. Start Postgres with `docker compose up -d postgres`. If Docker cannot start it, run `service postgresql start` instead and create a role `smmta` with password `smmta`.
3. Make sure the databases `smmta_next` and `filament_test` exist, owned by `smmta`.
4. For this session only, export:
   TEST_DATABASE_URL=postgresql://smmta:smmta@localhost:5432/filament_test
   JWT_SECRET=cloud-build-jwt-secret-32bytes-padding
   Do not write these, or any other secret, into a committed file.
5. Run `npm run build -w @smmta/shared-types`, then migrate the test database with
   `DATABASE_URL=$TEST_DATABASE_URL npm run db:migrate -w @smmta/api`.
6. Run `npm run gate` once to confirm the harness works before changing anything.
Wherever the runbook's Part A tells Roger to prepare a machine, this setup replaces it. There are no eBay credentials in this environment, so decision B27 applies: every test uses the fake, and the sandbox smoke test is written but skipped and logged as a blocker.

Read these three files completely before doing anything else:
- CLAUDE.md - how this codebase works
- docs/ebay/SPEC.md - the specification
- docs/ebay/EBAY_BUILD_PROMPTS.md - the runbook you are executing

Then execute Part D (global rules) and Part E (sections 0 to 12) of the runbook in order, one section at a time, from start to finish. Do not stop between sections to ask whether to continue, and do not end your turn until section 12 is marked DONE or the runbook's Part F says to halt. Do not ask any questions at any point; where something is ambiguous, apply the defaults in Part B, otherwise choose the option that is safest for stock, orders and the eBay seller account, record the choice in docs/ebay/BUILD_LOG.md, and carry on.

Before starting, read docs/ebay/BUILD_LOG.md if it exists. Skip any section it marks as DONE and resume at the first section not marked done.

GIT IN THIS SESSION:
- Work on the branch `feat/ebay-integration`, created from `main`. If this environment only lets you push to a branch it created for the session, use that branch instead and record its name at the top of docs/ebay/BUILD_LOG.md.
- Push the branch at the end of every section, so the work survives if this VM is reclaimed.
- Do not open a pull request, merge, tag or deploy. Roger will do those.

If you cannot reach developer.ebay.com in section 0, do not retry in other ways: apply decision B25 and log the blocker.

Finish by writing docs/ebay/HANDOVER.md as described in section 12, pushing the branch, and replying with a short summary: sections done, tests added, bugs fixed, and every open blocker.
```

---

## Part D — Global rules (apply to every section)

D1. **No questions, no pauses.** Decide, log, continue. The log entry format is in D9.

D2. **Branch and commits.** Work on `feat/ebay-integration` (create it from `main` if absent). Conventional Commits. One commit at the end of each section, message `feat(ebay): section N - <title>`, plus intermediate commits whenever the gate goes green after being red. Each bug found and fixed gets its own commit, `fix(ebay): <what>`, with its regression test in the same commit. Never force-push, never rebase, never touch other branches. Never merge, tag or deploy.

D3. **Nothing reaches a real eBay account.** Tests never open a network connection to eBay; they use the fake client and recorded fixtures. The switches in A4 stay at their defaults in every committed file. Never write `production` or `live` into an env file, fixture, seed or default. Code that makes an outbound change must pass through the guard built in section 1, which refuses when its switch is off or the channel is paused.

D4. **Do not break what exists.**
- Additive migrations only: new tables, new nullable columns, new enum values. No drops, renames or type changes on existing tables.
- Never run or edit a seed script that writes product, stock or category data.
- The storefronts, the Google feeds, supplier ordering, messaging and the Shopify and Etsy imports must behave exactly as before. Their existing tests must pass unchanged.
- The meaning of `product_channels` for storefront channels does not change.
- When a section changes a shared function (order creation, stock allocation, event handlers), add a test that proves the non-eBay path is unchanged before changing it.

D5. **Follow the repository's conventions.** `CLAUDE.md` is the source of truth. In particular: mirror the Luca pattern for the outbound client and its audit table; mirror the Mollie factory for the fake (`integrations/mollie/index.ts`); register jobs in `worker/registry.ts`; add every environment key to `config/env.ts` and `.env.example` (a test checks); British English in everything a person reads; eBay's own spelling on the wire (`fulfillment`, `canceled`). When this runbook and the repository disagree on style, the repository wins; when they disagree on behaviour, this runbook wins.

D6. **Testing per section.** Every section ends with this sequence, run from the repository root:

```bash
npm run build -w @smmta/shared-types
DATABASE_URL=<the test database> npm run db:migrate -w @smmta/api   # when the section added a migration
npm run gate                                                # typecheck, lint, tests for shared-types, api, worker
npm run lint:ts -w @smmta/web && npm run test -w @smmta/web # when the section touched apps/web
```

All must pass, apart from failures recorded in the section 0 baseline. If anything fails, read the failing output, fix the cause and rerun. Diagnose from the actual error, not from the symptom. After three full fix attempts on the same failure, mark the test `skip` with a comment `// BLOCKED: see docs/ebay/BLOCKERS.md#<id>`, write the blocker, and continue. Never delete a failing test, never loosen an assertion to make it pass, never mark a section DONE with unlogged failures, and never leave a test that existed before this build failing or skipped.

D7. **Bug-fix pass per section.** After the gate is green and before the section's commit, review the section's own changes (`git diff` from the previous section's commit) against this checklist, and fix what it finds, each fix with a failing test written first:

- Is every outbound call idempotent, logged, and behind the guard?
- What happens on a timeout, a 401, a 429, a 500, a malformed reply, and a duplicate or out-of-order event?
- Can any path sell, allocate or release the same unit of stock twice?
- Is every amount stored with its currency and every row with its channel?
- Does any site literal (`EBAY_GB`, `GBP`, `en-GB`, a 20% rate) appear outside the site profile?
- Is every query that touches products or stock batched or chunked for 100,000 rows?
- Is there a test for each "Tests" item in the section, and does each one fail if the behaviour is removed?
- Does anything a person reads use American spelling, or expose an internal ID where a name would do?

Then rerun D6. Record in the build log how many bugs the pass found and fixed.

D8. **Test infrastructure.** Section 0 establishes it. Postgres: the repository's test database, through `TEST_DATABASE_URL`. eBay: `FakeEbay`, injected through the factory; recorded request and reply fixtures under `apps/api/test/fixtures/ebay/`. Time: fake timers in any test involving schedules, token expiry, the revision counter, snapshot age or reminders. No test sleeps.

D9. **Logging.** Append to `docs/ebay/BUILD_LOG.md` at the end of each section, using plain hyphens exactly as shown, because a script reads this line:

```
## Section N - <title> - DONE <ISO timestamp>
Built: <bullets, file paths>
Decisions taken: <bullets, or "none">
Tests: <n added; gate result; n skipped (BLOCKERS #id)>
Bug-fix pass: <n found, n fixed>
Commit: <sha>
```

`docs/ebay/BLOCKERS.md` gets one entry per unresolved item: id, section, what was attempted, what was done instead, what Roger needs to do.

D10. **Secrets and data.** Never print a client secret, token, verification token or a real buyer's details into logs, tests or commits. The sync log stores excerpts with tokens removed. Fixtures use invented buyers at `@example.com`.

D11. **Scope discipline.** Build what the section says. Improvements outside the section go in `docs/ebay/IDEAS.md`, not in the code.

D12. **Resumability.** Each section starts by checking the build log for its own DONE marker and, if present, skips to the next. A section interrupted part-way is restarted from its first step; every step must therefore be safe to run twice.

D13. **One site today, more later.** Everything is keyed by channel. The UK is the only channel created. No code path may assume there is only one eBay channel, and section 1 adds a test that fails if a site literal appears outside the site profile.

---

## Part E — Sections

Each section has: Goal, Read, Build, Tests, Done when, Commit. "SPEC §" refers to headings in `docs/ebay/SPEC.md`. The bug-fix pass (D7) and the gate (D6) apply to every section and are not repeated.

---

### Section 0 — Discovery, baseline and reference material

**Goal.** Know the codebase well enough to build on it without guessing, record which tests pass today, and gather eBay's API definitions.

**Read.** `CLAUDE.md` in full. SPEC § Current system.

**Build.**

1. Create the branch. Create `docs/ebay/BUILD_LOG.md`, `BLOCKERS.md` and `IDEAS.md` with a title line each.
2. Survey the repository and write `docs/ebay/CONTEXT.md`, recording file paths and function names for each of these. Write "not found" where applicable.
   - Environment handling: `config/env.ts`, `ENV_KEYS`, the `.env.example` coverage test.
   - Migrations: where they live, the latest number, how one is generated and named, how the test database is migrated.
   - The Luca client and `gl_posting_log`; the Mollie factory and fake; `shared/crypto/encrypt.ts`.
   - The worker: `HANDLER_QUEUES`, `EVENT_HANDLERS`, `SCHEDULED_JOBS`, `feature-handlers.ts`, `job-failures.ts`, how a handler is registered and retried.
   - Domain events: `shared/events/types.ts` and `emit.ts`; how an event is emitted inside a transaction.
   - Channels: `channels`, `product_channels`, `ChannelService` and `getChannelPrice`; how a storefront decides a product is offered on it.
   - Products, groups, `attributes`, `attribute_axes`, images, weight, brand, EAN, category.
   - Stock: `getVariantAvailabilityBatch`, `getWarehouseFreeStock`, `decideLineFulfilment`.
   - **Every code path that changes a product's free stock**: reservation create, release and expiry; allocation and deallocation; goods received; stock adjustment; stocktake import; supplier poll results. One line each with file and function. Section 6 depends on this list.
   - Orders: `OrderService.create`, `changeStatus`, `allocateStock`; `MarketplaceService.importOrders`; what emits `order.paid` and every handler that consumes it; `label-trigger.ts`; the order-placed and dispatch email handlers and how they could be skipped by source channel.
   - Shipping: `ShipOrderService.ship` and `shipDropShipOrder`, what `order.dispatched` carries, the shipping label service, the order hold service, credit notes.
   - Supplier orders: the states of `supplier_orders` and what can still be cancelled.
   - Public webhook routes (payments, SendGrid, Twilio): how the raw body is kept, how the route is exempt from sign-in.
   - How operator alert emails are sent today (for example `SUPPLIER_ORDER_ALERT_EMAIL`), and the daily digest.
   - The admin app: router, navigation, API client, table and form components, the Integrations pages, the product, group and order pages.
   - The connector: `modules/mcp/tools.ts`, `docs/MCP-CONNECTOR.md` and the test that ties them.
   - VAT on order lines, `vatTreatment`, and the `currencies` table.
3. **Baseline.** Run the D6 sequence on the untouched branch. Record in CONTEXT.md under "Baseline": the number of tests passing, and by name every test failing or skipped today. These are not yours to fix and do not count against a section, but the list must not grow.
4. **Reference.** Try to download eBay's OpenAPI 3 JSON documents into `docs/ebay/reference/` for: Inventory, Fulfillment, Account v1, Account v2, Notification, Taxonomy, Metadata and Media. Each API's reference page on `developer.ebay.com` links its OpenAPI document; the addresses follow the pattern `https://developer.ebay.com/api-docs/master/<group>/<api>/openapi/3/<name>_oas3.json`. Also save whatever eBay publishes for the GraphQL Cancellation API operations named in SPEC § eBay platform. Record in CONTEXT.md which were obtained. For each one missing, log a blocker; decision B25 then applies.
5. **Harness.** Add every key from A3 and A4, plus `EBAY_VERIFICATION_TOKEN`, `EBAY_WEBHOOK_PUBLIC_URL`, `EBAY_ALERT_EMAIL` and `EBAY_DELETION_RETENTION_DAYS`, to `config/env.ts` with the safe defaults in A4, refusing unknown values, and to `.env.example` with empty or default values. Create the folders `apps/api/src/integrations/ebay/`, `apps/api/src/modules/ebay/`, `apps/api/scripts/ebay/` and `apps/api/test/fixtures/ebay/`, each with a short README pointing at `docs/ebay/SPEC.md`. Add an `npm run test:ebay` script to `apps/api` that runs only this integration's tests.

**Tests.** One trivial passing test in the new module. The `.env.example` coverage test passes. The gate result equals the baseline.

**Done when.** CONTEXT.md answers every bullet in step 2, the baseline is recorded, and the reference folder or its blockers exist.

**Commit.** `feat(ebay): section 0 - discovery, baseline and reference`

---

### Section 1 — Foundation: client, connection, sync log, site profile

**Goal.** A tested eBay client that can authenticate, call REST and GraphQL safely, and record every call; one connected account behind the `ebay-uk` channel; the switches; the Connection screen.

**Read.** SPEC § eBay platform (Authentication), § Architecture, § Data model, § Reliability, § Other eBay sites ("Built now", items 1, 2 and 4).

**Build.**

1. Migration: `channel_accounts`, `ebay_sync_log`, and `channels.account_id`, as in SPEC § Data model. Add an idempotent script `scripts/ebay/bootstrap-ebay-channel.ts` that makes sure the `ebay-uk` channel exists and has a site profile in `config`.
2. `modules/ebay/site-profile.ts`: a typed profile (marketplace ID, currency, language, home country, VAT handling, SKU suffix, variation cap, readiness check list) loaded from the channel. The UK defaults live here and nowhere else.
3. `integrations/ebay/`, knowing nothing about products or orders:
   - `ebay.types.ts`: the `EbayGateway` port, split into a listing half and an order half, with typed requests and replies generated or copied from the reference documents.
   - `ebay-auth.ts`: consent URL, code exchange, refresh. Access tokens are refreshed five minutes before expiry; concurrent callers share one refresh. The refresh token is stored with `encrypt()`.
   - `rest-transport.ts`: base address from `EBAY_ENV`; language and marketplace headers from the site profile; one refresh and one retry on 401; a typed rate-limit error on 429 carrying the reset time; bounded retries with backoff on 5xx; a timeout that surfaces as an **ambiguous** result, distinct from a failure.
   - `graphql-transport.ts`: the same, and it inspects every reply for errors, including `RATE_LIMITED` inside an HTTP 200.
   - `ebay.fake.ts`: an in-memory eBay holding inventory items, offers, item groups, listings, policies, locations, orders, fulfilments, cancellations and subscriptions. It records every call and can be scripted to fail, time out, rate-limit or reply slowly.
   - `index.ts`: the factory, returning the fake under test or when no client ID is set, as the Mollie factory does.
4. `modules/ebay/sync-log.ts`: `runLogged(key, fn)`. A call already recorded as succeeded is not repeated. Attempts, status, HTTP status and redacted excerpts are stored. An ambiguous result is stored as such and is never retried blindly: the caller must supply a reconcile step that reads eBay's state first.
5. `modules/ebay/guard.ts`: `assertOutboundAllowed(kind, channel)`, checking the switch for that kind and the channel's Pause flag. In `dry-run` listing mode the call is not made and the sync log records what would have been sent.
6. Admin routes under `/api/v1/ebay`: connection status, start consent, consent callback (the `state` value is signed and single-use), pause and resume, today's call counts.
7. Admin app: **Integrations → eBay → Connection**, showing account, environment, token expiry, each switch's state, Pause, and "Connect to eBay". Leave the existing Marketplace import page alone.
8. Job `ebay-token-check`, daily, in the registry: warns when the refresh token is within 30 days of expiry.
9. A test, `no-site-literals.test.ts`, that scans `src/integrations/ebay` and `src/modules/ebay` and fails if `EBAY_GB`, `GBP`, `en-GB` or a hard-coded VAT rate appears outside the site profile, fixtures and tests.

**Tests.**

- Auth: code exchange; early refresh with fake timers; ten concurrent callers cause one refresh; a revoked token marks the account and stops calls.
- Transports: 401 then success retries once only; 429 raises the rate-limit error and pauses that API's queue until reset; GraphQL `RATE_LIMITED` in a 200 is treated the same; 5xx retries are bounded; a timeout returns ambiguous.
- Sync log: the same key twice makes one call; an ambiguous result calls the reconcile step before any retry; excerpts contain no token.
- Guard: each switch off refuses its kind; Pause refuses all outbound kinds and allows order import; dry-run makes no call and logs one row.
- Routes: status; callback with a wrong or reused `state` is refused; pause and resume.
- Token storage round-trips through `encrypt()` and is never returned by any route.
- Admin: the Connection screen renders the not-connected, connected, paused and expiring states.

**Done when.** The fake account connects through the routes in a test, a refresh is logged, and the literal test passes.

**Commit.** `feat(ebay): section 1 - client, connection, sync log and site profile`

---

### Section 2 — Notifications

**Goal.** One public endpoint that accepts eBay's events, proves they are genuine, stores each once, and hands them to a processor.

**Read.** SPEC § eBay platform (Notifications), § Data model (`ebay_notifications`), § Reliability. Decisions B13, B29, B30.

**Build.**

1. Migration: `ebay_notifications`.
2. Public routes, exempt from sign-in the way the other webhooks are:
   - `GET`: answers eBay's challenge with the SHA-256 hex digest of challenge code, verification token and endpoint address, in that order, as `{"challengeResponse": "..."}`.
   - `POST`: keeps the raw body; decodes `X-EBAY-SIGNATURE`; fetches the public key by its ID through the client and caches it for one hour; verifies the signature. Invalid: reply 412 and store nothing. Valid: insert one inbox row keyed by eBay's notification ID, queue `ebay-notification-process`, reply 200. A duplicate ID replies 200 and queues nothing. No other work happens inside the request.
3. `ebay-notification-process`: dispatches by topic to a handler registry. Topics with no handler yet are stored as `unhandled` so they can be replayed once sections 7 and 9 add theirs.
4. Handlers in this section:
   - `AUTHORIZATION_REVOCATION`: mark the account revoked, pause the channel, raise an alert record.
   - `MARKETPLACE_ACCOUNT_DELETION`: decision B30.
   - `ORDER_RETURN_ACTIVITY` and `ORDER_INQUIRY_ACTIVITY`: decision B29.
5. `modules/ebay/subscriptions.ts`: creates the destination and the subscriptions listed in SPEC, idempotently, from `EBAY_WEBHOOK_PUBLIC_URL` and `EBAY_VERIFICATION_TOKEN`. It runs only from a "Set up notifications" button on the Connection screen, never automatically.
6. An admin route and button to replay an inbox row.

**Tests.**

- The challenge reply matches a known vector.
- Signature: a valid payload signed with a generated key is accepted; a changed body, a changed signature and an unknown key ID are each refused with 412; the key is fetched once within the hour and again after it, with fake timers.
- The same notification delivered three times is stored and processed once.
- Revocation pauses the channel.
- An unhandled topic is stored, and replay processes it once a handler exists.
- With `EBAY_ORDER_IMPORT_ENABLED=false` events are still stored and nothing is processed.
- The route needs no sign-in, and every other `/api/v1/ebay` route does.

**Done when.** A signed test event travels from the route to a handler exactly once.

**Commit.** `feat(ebay): section 2 - notification endpoint and inbox`

---

### Section 3 — Mapping: categories, item specifics, delivery costs, policies

**Goal.** Everything a listing needs that is not on the product: its eBay category and item specifics, its postage policy, its location, and the seller's returns and payment policies.

**Read.** SPEC § Delivery charges, § Data model (`channel_delivery_costs`, `ebay_category_map`), § Admin UI, § Listing engine (Readiness checks). Decisions B3, B11, B12, B17.

**Build.**

1. Migrations: `channel_delivery_costs`, `ebay_category_map`.
2. **Delivery costs.**
   - Service with two kinds of row, both keyed by channel, destination and currency: warehouse weight bands (`max_weight_kg`, `cost`, optional `additional_item_cost`) and supplier rows (`supplier_id`, `cost`).
   - Validation: bands ascend without overlap; one row per supplier; amounts are positive.
   - Supplier rows are offered prefilled from `suppliers.delivery_charge_gbp` for every supplier taking drop-ship orders. Saving writes only to `channel_delivery_costs`.
   - `resolveDeliveryCost(product, source, channel)`: the supplier's row for a drop-ship product; the band covering `products.weight` for a warehouse product; otherwise a reason (`no weight`, `above heaviest band`, `supplier has no cost`).
   - Saving a row creates or updates one eBay fulfilment policy through the Account API (flat cost, domestic only, handling time from decision B12) and stores its ID. Unchanged rows make no call. The shipping service code comes from the site profile; find valid codes in the reference documents, and if none can be confirmed leave it as a channel setting and log a blocker.
3. **Policies and locations.** List the seller's payment and returns policies for the site and store the chosen IDs on the channel. Create one eBay inventory location per warehouse and one per drop-ship supplier, idempotently, with keys derived from their slugs.
4. **Categories and item specifics.** Per channel: map each of our categories to an eBay category, with eBay's suggestions shown for the category name; fetch and cache the required and recommended item specifics for a mapped category; hold default values per category.
5. **Sizes.** A size map per mapped category from our size values to eBay's allowed values for that category, starting from the ordering in `modules/storefront/sizes.ts`. An unmapped size is reported, not guessed.
6. Admin routes and two screens: **Delivery costs** (the two tables in SPEC) and **Categories and specifics**. The Connection screen gains the policy pickers.

**Tests.**

- Band resolution at each edge: exactly on a limit, just above it, above the heaviest band, no weight.
- Overlapping or descending bands are refused.
- Supplier rows are prefilled from the shop charge; changing the eBay cost leaves `suppliers.delivery_charge_gbp` untouched, and the reverse.
- Saving a cost twice makes one create and no second call; changing it makes one update.
- Every row stores channel, destination and currency.
- Category map create, change and remove; item specifics are cached and refreshed after their time-to-live.
- Size map: mapped, unmapped, and case differences.
- Location and policy set-up is idempotent.
- Admin: the Delivery costs page adds, edits and validates rows of both kinds.

**Done when.** A cost saved on the page exists as a policy in the fake, and a mapped category shows its required item specifics.

**Commit.** `feat(ebay): section 3 - category mapping and delivery costs`

---

### Section 4 — Listing scope, rules and single listings

**Goal.** The engine that decides what is listed, and the publisher that lists a single product.

**Read.** SPEC § Listing engine, all of it except "Variation listings". SPEC § Data model. Decisions B2, B4, B6, B7, B8, B15, B16.

**Build.**

1. Migrations: `channel_listing_scopes`, `channel_listing_rules`, `product_group_channels`, `ebay_listings`, `ebay_listing_items`, and the three new columns on `product_channels`. Seed the two default rules for `ebay-uk` idempotently. Seed no scope entries.
2. **Scope resolver.** A pure function for the precedence in SPEC (product, group, brand, category, supplier, store, everything; exclusion wins a tie) and a batched SQL form that resolves scope for many products at once. "Store" means the product is offered on that storefront channel by the existing `ChannelService` rules. With no entries, nothing is in scope.
3. **Rules engine.** Pure. Inputs: availability from `getVariantAvailabilityBatch`, the channel price, the supplier snapshot age, the rule rows. Thresholds are "over", so 10 does not pass "over 10". Hysteresis: a product already listed is not withdrawn for falling below a threshold.
4. **Readiness checks.** Pure, returning every failing reason, as listed in SPEC and amended by decisions B4 and B15.
5. **Listing mode.** Auto, Always, Never, on product and on group.
6. **Life cycle.** The seven states in SPEC as an explicit state machine with the allowed transitions and nothing else.
7. `ebay-listing-evaluate`, hourly at five past: incremental (only products whose stock, price, scope, mode or content changed since the last run), with a full pass nightly; chunked; writes the desired state and queues work. It makes no eBay call itself.
8. `ebay-listing-publish`: for a single product, creates or replaces the inventory item, creates or updates the offer, publishes it; or withdraws it. Every call goes through the guard and the sync log. After an ambiguous result it reads the offer by SKU before deciding whether to create again.
9. **Mapping** from product to inventory item and offer: title and description per decision B16, absolute HTTPS image addresses, brand, EAN or part number, item specifics from the category defaults, weight, price in the site currency, the delivery cost's policy, the location for the product's source, the returns and payment policies.
10. **SKU map.** `ebay_listing_items.sku` is written here and is the only way anything later turns an eBay SKU back into a product.
11. Admin routes and screens: **Scope and rules** (with a preview of how many products a change would add or remove before saving), **Listings**, **Not ready**, and an eBay panel on the product page with mode, quantity cap, status, "List now" and "End listing".

**Tests.**

- Scope: a table-driven test for every level and every tie; no entries means nothing in scope; a product with no `product_channels` rows is not in scope until included; store membership follows the storefront rules; a new storefront channel can be scoped without code.
- Rules: stock of 10 and 11 against "over 10"; 2 and 3 against "over 2"; price of 49.99 and 50.00; snapshot age either side of 12 hours; narrowing by store, supplier, brand and category.
- Hysteresis: a listed product at stock 10 stays listed.
- Modes: Always lists without a rule; Never ends a live listing; a group's mode applies to its products unless a product overrides it.
- Readiness: one test per reason; several reasons are all reported.
- State machine: every allowed transition, and a refused one.
- Evaluate: an unchanged product is not looked at; a changed one is; the nightly pass looks at all; 30 days out of stock ends the listing, with fake timers.
- Publish: a qualifying product is live in the fake after one evaluate and one publish; the same job run twice makes no second listing; an ambiguous create followed by a retry makes one listing; dry-run makes no call and logs it; with listing mode empty the job refuses; Pause stops it.
- Mapping: title cut at a word boundary at 80 characters; image addresses are absolute HTTPS; price and currency come from the channel and profile.
- Admin: the preview count matches what saving then does.

**Done when.** In an integration test, including one product in scope and raising its stock over the threshold produces one live listing in the fake, and excluding it ends that listing.

**Commit.** `feat(ebay): section 4 - listing scope, rules and single listings`

---

### Section 5 — Variation listings

**Goal.** A product group becomes one eBay listing with a variation per colour and size, each with its own SKU, price and stock.

**Read.** SPEC § Listing engine (Variation listings). Decisions B15, B18.

**Build.**

1. Group mapping, as in the SPEC table: one inventory item per variant, one offer per variant, the inventory item group with shared item specifics, the varying specifics from `attribute_axes`, pictures varying by colour, then publication by group.
2. Group rules:
   - A group is listed when at least one in-scope variant passes the rules.
   - Variants in scope but below threshold are included at quantity zero.
   - A variant failing a readiness check, out of scope, or outside the price rule is left out.
   - A product with no group, or a group with one eligible member when first listed, is a single listing. Once a group listing exists it stays a group listing.
3. Size normalisation through the section 3 size map. An unmapped size holds that variant back as Not ready and does not stop the others.
4. Splitting: a group with more variants than the profile's cap is split by colour into several listings. The split is deterministic and stable: adding a colour later must not move existing colours between listings.
5. One postage policy per listing: where variants come from both warehouse and supplier, use the cost and dispatch time of the slower, dearer source.
6. Changes after publication: a new variant is added to the existing listing; a variant that leaves scope goes to quantity zero and is then removed from the group; a product moved to another group leaves its old listing before joining the new one. The eBay listing ID does not change through any of these.
7. The product group page gains the eBay panel, with the group-level mode.

**Tests.**

- A colour-only filament group and a size-and-colour clothing group each map to the expected item group, checked against fixtures.
- One variant over threshold lists the group; the others appear at zero.
- An unmapped size holds back one variant only.
- 251 variants split into two listings; adding a colour afterwards moves nothing.
- Mixed sources choose the slower, dearer policy.
- Adding, removing and moving a variant keep the listing ID.
- Buying one variation in the fake reduces only that SKU.
- A group whose members were first listed singly is not silently converted.

**Done when.** A size-and-colour group is one listing in the fake with the right grid, prices and quantities.

**Commit.** `feat(ebay): section 5 - variation listings`

---

### Section 6 — Stock and price sync

**Goal.** eBay shows the right quantity and price: decreases within a minute, everything reconciled hourly, eBay read back nightly.

**Read.** SPEC § Stock and price sync, all of it. The list of stock-changing code paths in `docs/ebay/CONTEXT.md`. Decision B8.

**Build.**

1. The quantity formula as one pure function: `min(cap, max(0, free stock - channel buffer))`, using warehouse free stock when above zero and supplier free stock otherwise, never the two added together.
2. A new domain event, `stock.level_changed`, carrying product IDs, emitted in the same transaction by each stock-changing path listed in CONTEXT.md. If a path cannot be changed safely, leave it, log it, and rely on the hourly reconcile for it. The storefront checkout path must not get measurably slower: emit, do not compute.
3. `ebay-stock-push`: triggered by that event for products with an active listing item; recomputes the quantity; sends it only if it is lower than the last value pushed. Changes to one listing inside 60 seconds are merged into one pass. Pushes for one SKU never run concurrently.
4. `ebay-stock-sync`, hourly at 25 past: computes quantity and price for every active listing item, compares with `last_pushed_qty` and `last_pushed_price`, and sends only the differences. Increases and price changes travel here. A completed supplier poll queues the same work for that supplier's SKUs.
5. The revision counter: per listing per calendar day. Above 200, increases and price rises wait for the next day and only decreases are sent. It resets at midnight in the site's time zone.
6. `ebay-drift-check`, nightly at 03:30 UK time: reads quantities and prices back from eBay in pages, corrects differences, and stores a report for the digest. It also runs the anonymisation step from decision B30.
7. "Sync now" on a listing and on the Listings screen.
8. A listing at quantity zero stays live; the state becomes Out of stock and returns to Active when stock does.

**Tests.**

- The formula, table-driven: cap, each buffer, zero and negative free stock, warehouse and supplier never summed.
- Each stock-changing path emits the event exactly once, in its own transaction, and emits nothing if the transaction rolls back.
- After an allocation takes the last unit, the fake shows zero after one job cycle.
- An increase is not pushed immediately and is pushed by the next reconcile.
- A second reconcile with nothing changed makes zero calls.
- A price change reaches eBay on the next reconcile, and at once with "Sync now".
- Revision counter: at 200 an increase waits and a decrease goes; the counter resets at midnight, with fake timers.
- Twenty changes to one listing inside 60 seconds produce one pass.
- Two pushes for one SKU do not overlap.
- Drift: a quantity changed behind our back in the fake is corrected and reported; no differences produces an empty report.
- `EBAY_STOCK_PUSH_ENABLED=false` and Pause each stop every push.
- A rate-limit reply pauses the queue and resumes after the reset time.
- Storefront regression: the existing reservation and checkout tests pass unchanged.

**Done when.** A storefront sale of the last unit sets the eBay quantity to zero in an integration test, and the nightly check then reports no differences.

**Commit.** `feat(ebay): section 6 - stock and price sync`

---

### Section 7 — Orders

**Goal.** A paid eBay order becomes an allocated order in SMMTA-NEXT within seconds, once, with drop-ship lines routed to their supplier.

**Read.** SPEC § Orders, all of it except "Tracking back to eBay". SPEC § Current system (the three gaps). Decisions B10, B14, B20, B21, B22, B23, B24.

**Build.**

1. Migrations: `ebay_order_links`, `ebay_order_errors`, `customers.marketplace_usernames`.
2. The order mapper: eBay's order to a `MarketplaceOrder` plus the eBay extras. Site, currency, tax eBay collected, delivery charge, dispatch-by date, buyer username and phone are read from the order. Each line's product comes from the SKU map, not from matching a stock code. VAT per line comes from `vatRateFor`.
3. Import service around `MarketplaceService.importOrders`, in one transaction where the existing code allows:
   - skip if the eBay order ID is already linked;
   - match the customer per decision B22, with marketing consent none;
   - create the order with source channel eBay;
   - decide each line's source with `decideLineFulfilment`;
   - allocate warehouse lines;
   - emit `order.paid` with source `ebay`, so the existing handler raises supplier orders for drop-ship lines;
   - write `ebay_order_links` with each line's eBay line item ID;
   - if a line cannot be fulfilled from anywhere, hold the order with a reason and raise an alert record.
4. Change the order-placed email handler to skip orders whose source channel is eBay (decision B20). Prove first, with a test, that storefront orders still get theirs.
5. `ebay-order-import`: imports one order by ID; three attempts; then an `ebay_order_errors` row with the reason.
6. `ebay-order-poll`, every five minutes: orders modified since the last successful run less a 30-minute overlap, paid only, each handed to the import job. The watermark advances only after a clean run.
7. The `ORDER_CONFIRMATION` notification handler queues the import job. Replay the inbox rows left unhandled by section 2.
8. Decision B14: the order note for an overseas or hub-shipped order. Use the fields in the Fulfillment reference that mark eBay's international shipping; if none can be confirmed, compare the delivery country with the profile's home country only, and log a blocker.
9. Remove the old connector (decision B24). Update the existing tests that referenced it; do not delete coverage of `MarketplaceService`.
10. Admin: the **Order errors** screen with Retry; the eBay block on the order page (eBay order number, dispatch-by date, buyer username); an eBay filter on the order list.

**Tests.**

- Mapper, against fixtures: one line; several lines; quantity above one; a variation; a discount; a postage charge; an overseas address; no email address; a zero-rated category.
- The same order delivered by webhook and by poll, in either order and at the same moment, creates one order.
- An unknown SKU produces an error row and no order; adding the listing item and pressing Retry imports it.
- Warehouse lines are allocated; shop availability for that product falls; the section 6 push fires.
- A drop-ship line produces a `supplier_orders` row through the existing handler.
- A mixed order does both.
- No order-placed email is queued for an eBay order; one still is for a storefront order.
- No label is bought on `order.paid` for an eBay order; the allocation rule behaves as it does for other orders.
- The eBay buyer is not added to any marketing list or audience and has consent none.
- A repeat buyer matches by username even with a different alias email.
- Stock gone: the order is held and an alert is recorded.
- Poll: the watermark and overlap, with fake timers; an unpaid order is ignored; a failed run does not advance the watermark.
- `EBAY_ORDER_IMPORT_ENABLED=false`: the event is stored and nothing is imported.
- The existing `marketplace.service` tests pass; the Shopify and Etsy import routes still work.

**Done when.** A purchase made in the fake appears as an allocated order with its supplier order row, exactly once, in an integration test.

**Commit.** `feat(ebay): section 7 - order import`

---

### Section 8 — Tracking upload

**Goal.** When an eBay order is dispatched, eBay is told the courier and tracking number for the lines in that parcel.

**Read.** SPEC § Orders (Tracking back to eBay). Decision B20.

**Build.**

1. A handler on `order.dispatched` for orders linked to eBay, queueing `ebay-fulfilment-push`.
2. The job creates one shipping fulfilment per parcel, naming the eBay line item IDs and quantities in it, with the courier code and tracking number. The idempotency key is the order plus the parcel.
3. Supplier-shipped parcels: the same job, fed by the existing `shipDropShipOrder` path with the supplier's courier and tracking number.
4. Courier mapping: a channel setting from our courier names to eBay's carrier codes, edited on the Connection screen, seeded with the couriers found in the codebase. An unmapped courier is sent as eBay's "other" value with the name, and flagged on the order.
5. No tracking number: do not send; flag the order and record an alert.
6. Skip the dispatch email for eBay orders (decision B20), with a test that storefront orders still get theirs.
7. `ebay-dispatch-watch`, daily: alerts on any eBay order within 24 hours of its dispatch-by date and not shipped.
8. The order page shows whether and when tracking reached eBay, with a "Send again" action.

**Tests.**

- One parcel: one fulfilment with the right lines, courier and number.
- A warehouse parcel and a supplier parcel for one order: two fulfilments, each with its own lines.
- The job run twice, and a retry after an ambiguous result, leave one fulfilment per parcel.
- An unmapped courier is sent as "other" and flagged.
- A missing tracking number sends nothing and raises the alert.
- `EBAY_FULFILMENT_PUSH_ENABLED=false` sends nothing.
- No dispatch email for an eBay order; one for a storefront order.
- The late-dispatch alert fires once, with fake timers.

**Done when.** Shipping an imported order in an integration test puts tracking on the order in the fake.

**Commit.** `feat(ebay): section 8 - tracking upload`

---

### Section 9 — Cancellations

**Goal.** A cancellation on eBay cancels the order and releases its stock, unless goods are already moving, in which case a person decides.

**Read.** SPEC § Cancellations, returns and refunds, except the last subsection. Decisions B9, B26, B29.

**Build.**

1. The decision table in SPEC as one pure function from (eBay event, facts about the order) to an action. Six rows, plus the variant of each "approve" row when automatic approval is off, which holds instead.
2. Facts are read fresh inside a transaction: picked or not, label bought or not, each supplier order's state, shipped, invoiced.
3. Actions:
   - **Approve**: the Cancellation API call, then cancel locally. Decision B26 applies on any error.
   - **Cancel locally**: `changeStatus` to cancelled, which releases allocated stock; cancel supplier order rows not yet placed; void an unused label if the label service can; add an order note.
   - **Hold**: the existing order hold service with a reason; an alert record now and a reminder after 24 hours.
   - **Credit note**: through the existing service, for an order already invoiced.
   - **Release**: lift the hold when eBay reports the request declined or withdrawn.
4. Job `ebay-cancellation` applies the decision for one order. Two routes queue it: the `ORDER_CANCELLATION_ACTIVITY` handler, and the order poll reading each changed order's cancel status. Replay any such inbox rows left unhandled.
5. "Cancel on eBay" on the order page: creates a seller cancellation with a reason, after a warning about the effect on the seller rating.
6. Released stock is not pushed to eBay immediately; the hourly reconcile raises the quantity.

**Tests.**

- One test per row of the decision table, and one per approve row with automatic approval off.
- The same event delivered three times acts once.
- The webhook route and the poll route reach the same result, and both arriving acts once.
- A cancellation that arrives before its order has been imported is kept and applied after import.
- A supplier order already placed leads to a hold, never an automatic cancellation.
- A Cancellation API error or ambiguous result leads to a hold and an alert, and the order is not cancelled locally.
- Stock is released exactly once; the eBay quantity rises on the next reconcile, not before.
- The 24-hour reminder fires once, with fake timers.
- An invoiced order gets a credit note.
- Non-eBay orders: the existing cancellation tests pass unchanged.

**Done when.** A buyer cancellation in the fake, with automatic approval on in the test, cancels the order and frees its stock in an integration test; with it off, the order is held.

**Commit.** `feat(ebay): section 9 - cancellations`

---

### Section 10 — Operations: alerts, digest, activity, connector, documents

**Goal.** A person can see what the integration is doing, is told when it needs them, and can find out how to run it.

**Read.** SPEC § Reliability (Alerts), § Admin UI. `docs/MCP-CONNECTOR.md`.

**Build.**

1. Turn the alert records made in earlier sections into sent alerts: to `EBAY_ALERT_EMAIL`, through the mechanism operator alerts already use, and shown in the admin. One alert per cause, not one per retry. The seven alerts in SPEC, plus the hold and missing-tracking alerts from sections 7 to 9.
2. An eBay block in the daily digest: orders imported, listings added and ended, errors, drift found overnight, anything waiting for a person.
3. The **Activity** screen: the sync log, filtered by listing, order, operation and result, with the notification replay action.
4. Finish the **Listings** screen: our quantity beside eBay's last pushed value, price, delivery cost, last sync, last error, and the bulk actions.
5. Connector tools `admin_ebay_status`, `admin_ebay_listings` and `admin_ebay_order_errors`, listed in `docs/MCP-CONNECTOR.md`.
6. Documents:
   - `docs/ebay/RUNBOOK.md`: connect, set up notifications, enter delivery costs, map a category, set scope, read Not ready, pause, replay, reconnect after expiry.
   - A new "eBay integration" section in `CLAUDE.md`, in the style of the existing integration sections.
   - An entry in `docs/CHANGELOG.md`.
7. Check `.env.example` documents every key with a comment.

**Tests.**

- Each alert can be triggered and is sent once for repeated causes.
- The digest renders the eBay block with and without activity.
- The connector tools return the documented shape, and the test tying tools to the document passes.
- Admin: Activity filters; Listings bulk actions.

**Done when.** Every alert in SPEC has a test that triggers it, and the runbook covers each step in item 6.

**Commit.** `feat(ebay): section 10 - alerts, activity and documents`

---

### Section 11 — Full verification pass

**Goal.** Prove the whole integration together, under load and under failure, and fix what that finds.

**Build and run.**

1. **End to end, against the fake, on a freshly migrated test database.** Write it as `apps/api/scripts/ebay/e2e-fake.ts` and as one integration test. In order: connect; set up notifications; enter delivery costs; map a category; include one store in scope; evaluate and publish, giving one single listing and one variation listing; a storefront sale lowers the eBay quantity; an eBay order arrives by webhook and is allocated, with a supplier order row for its drop-ship line; dispatch puts tracking on eBay; a second order is cancelled by its buyer and its stock is released; the hourly reconcile raises the quantity; the nightly check finds no differences; Pause stops every outbound call while an order still imports.
2. **Load.** With 100,000 synthetic products in 10,000 groups: a full evaluate pass, an incremental pass with 100 changes, and a reconcile over 5,000 active SKUs with 50 changes. The reconcile must make exactly 50 calls. Record the timings in the build log, add indexes where a query scans, and record them.
3. **Failure drills**, each a test: eBay returning 500 for ten minutes, after which nothing is lost and work resumes; every notification delivered three times; a cancellation before its order; the access token expiring mid-run; a rate-limit window; the worker stopping half-way through a publish and restarting.
4. **Audits**, each recorded in the build log with its result:
   - no eBay address or HTTP call outside `integrations/ebay`;
   - no use of the Trading API, Platform Notifications or the legacy Post-Order API;
   - no site literal outside the site profile;
   - no `production` or `live` in any default, fixture or env file;
   - no token, secret or real-looking buyer in fixtures or logs;
   - every new job is in the registry; every new env key is in `.env.example`;
   - every outbound call site passes through the guard and the sync log.
5. **Regression.** The full D6 sequence, plus the test command of every other workspace whose files this build changed. Compare with the section 0 baseline: no test that passed then may fail or be skipped now.
6. **Bug bash.** Read the whole branch diff, one area at a time (client, notifications, mapping, listing, stock, orders, tracking, cancellations, admin), against the D7 checklist and against each requirement R1 to R9 in SPEC. Fix what it finds, test first, one commit per bug. Retry every `BLOCKED` skip from earlier sections with the whole system in place, and un-skip those that now pass.
7. **Sandbox smoke**, only if the variables in A3 are present: `apps/api/scripts/ebay/sandbox-smoke.ts` connects with the refresh token, creates one inventory item and offer, publishes it, changes its quantity, reads it back and withdraws it. Any difference between eBay's real replies and the types marked `// UNVERIFIED` is fixed and recorded. If the variables are absent, write the script anyway and log the blocker.
8. Review `IDEAS.md` and `BLOCKERS.md`; make sure every blocker says what Roger needs to do.

**Done when.** The end-to-end test passes on a fresh database, the regression matches or beats the baseline, and the build log holds the timings, drill results, audit results and the bug count.

**Commit.** `feat(ebay): section 11 - verification pass`

---

### Section 12 — Handover

**Goal.** `docs/ebay/HANDOVER.md`, written for Roger, that takes the integration from a tested branch to a live UK listing safely.

**Write, in this order.**

1. **What was built**: one paragraph, and a table of the sections with their commits, tests added and bugs fixed, from the build log.
2. **Decisions taken outside Part B**: every "Decisions taken" line from the build log, consolidated.
3. **Blockers**: a copy of `BLOCKERS.md`, with the action for each.
4. **Still for Roger to decide**: the entries of SPEC § Open questions that Part B answered only with a default, each with the default applied and where to change it.
5. **On eBay's side**, as a checklist: the items in SPEC § eBay platform ("Set up on the eBay side"), plus choosing the returns and payment policies, and deciding whether International Shipping stays on.
6. **Sandbox check**, as a checklist: add the sandbox keyset; connect from the admin; press "Set up notifications"; run the sandbox smoke script; make a test purchase with the sandbox buyer and follow it through import, dispatch and cancellation.
7. **Production pilot**, as a checklist:
   - Merge the branch; tag and deploy together, as `CLAUDE.md` requires; run the migrations; run `bootstrap-ebay-channel`.
   - Set the production keys with `EBAY_ENV=production`; connect; set up notifications.
   - Enter delivery costs; map the categories of the pilot products.
   - Set `EBAY_LISTING_MODE=dry-run` for a day and read the Activity screen.
   - Include ten products in scope by hand, with mode Always and the rules left off. Set `EBAY_LISTING_MODE=live`.
   - Turn on stock push, order import and tracking upload.
   - Run for seven days. The pilot passes with no oversell, no missed order and no unexplained drift.
   - Then widen scope one category at a time, and turn on automatic cancellation approval only once comfortable.
8. **What to watch in the first month**: order errors, the nightly drift report, late-dispatch alerts, the revision counter on large listings, eBay's seller level.
9. **How to stop it**: Pause, each switch, and what each leaves running.
10. **How to operate from Claude**: ten example requests using the connector tools.

Mark every section DONE in the build log, push the branch if decision B31 allows, and stop.

**Commit.** `docs(ebay): section 12 - handover`

---

## Part F — If a section cannot start

If a section's prerequisites are missing (a table or function this runbook names does not exist in this repository, a reference document is absent, an earlier section left a blocker), the session does the largest part that is possible, builds any missing prerequisite in the simplest form that satisfies this runbook and only this runbook, logs a blocker with what was assumed, and continues.

The run halts only in two cases, and in both it writes the reason at the top of `docs/ebay/BLOCKERS.md` first:

- The repository cannot be built or tested at all after section 0 (no Postgres, dependencies will not install, or the gate fails before any change in a way that hides new failures).
- Continuing would require an action this runbook forbids: a call to a real eBay account, a destructive migration, a change to another branch, or a production credential.
