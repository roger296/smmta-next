# Messaging build log

The build of docs/messaging/SPEC.md, phase by phase: what was built, the
decisions taken on the way, and what to run after deploying.

## Phase 1 — Foundation

**Schema (migration 0053, additions only):**
- `message_brands`: one row per shop, keyed to its sales channel. Seeded for
  the two shops that exist: **CleverDeals Filament Shop**
  (`filament-store`, https://filament.cleverdeals.net, digest by materials)
  and **CleverDeals Clothes Shop** (`clothes-shop`,
  https://clothes.shop.cleverdeals.net), both from `sales@cleverdeals.net`.
- `contact_brands`: how a contact is connected to each shop.
- `contact_addresses`: each contact's addresses on each channel. Every existing
  contact got its email row.
- `contact_channel_consent` with its log `contact_consent_events`: SMS and
  WhatsApp consent. Both are trigger-guarded like email's, and the log is
  append-only.
- `contact_brand_optouts`: per-shop opt-outs.
- `contact_lists`: the list registry, seeded from the lists contacts already
  carry.
- Columns:
  - `sales_channel_id` on orders, reservations, back-in-stock requests,
    newsletter sign-ups and baskets;
  - `brand_id` and `channel` on campaigns (existing campaigns are now the
    Filament Shop's);
  - `channel`, `brand_id`, `address` and `provider_message_id` on sends;
  - `channel` on events.

**Behaviour:**
- **Checkout:** a storefront's API key names its sales channel. Its basket
  reservation records the channel, and the order inherits it.
- **Order processing** (`AttributionService`):
  - records the contact as that shop's customer, with order count and first
    and last order;
  - keeps the delivery phone number as an SMS address with **no consent**
    (D5).
- **Sign-ups, checkout consent, baskets and back-in-stock requests** record
  their shop and connect the contact to it.
- **The gate** has a new reason, `brand_opt_out`. A per-shop opt-out holds
  back that shop's marketing and service mail; order mail and requested
  messages, such as back in stock, still go.
- **The email sender** takes only `channel = 'email'` sends from the shared
  queue.
- **Send mode per channel:** `SMS_SEND_MODE` and `WHATSAPP_SEND_MODE`, with
  their allowlists, are added alongside `EMAIL_SEND_MODE`. All three now treat
  an **empty** value as off. Before this, an empty `EMAIL_SEND_MODE`, which is
  what compose passes when the variable isn't set, would have stopped the API
  from booting.

**Decision taken on the way:**
- SMS and WhatsApp consent have their own log, `contact_consent_events`,
  rather than a `channel` column on `email_consent_events`. Email's statuses
  have no `none`, and D5 needs one. Email's log and trigger are unchanged.
  This is noted in SPEC 4.4.

**After deploying phase 1, run once** from the api container, dry run first:

```bash
cd /app/apps/api
npx tsx scripts/messaging/backfill.ts --fallback-shop filament-store \
  --list-shop "Maki=filament-store" --list-shop "CD Web Signups=filament-store" \
  --list-shop "Friends=clothes-shop" --dry-run
# then the same without --dry-run
```

`--fallback-shop` places old shop orders and sign-ups that can't be placed by
their products. Add `--fallback-until <date>` if some of them belong to the
clothes shop.

Also check that each storefront's API key has its `channel_id` set (Settings,
or the `api_keys` table). A key without one records no shop.

**Tests:** `src/modules/messaging/foundation.test.ts` (16) covers:
- phone numbers;
- the consent rules, triggers and append-only log;
- addresses, including D5's "no consent" flag;
- shop connections and order counts;
- order processing and the delivery phone;
- the per-shop opt-out in the gate and the queue;
- the sender's channel filter;
- a sign-up through the storefront API;
- the backfill, including that it is idempotent;
- send modes per channel.

The full API suite passes: 1,450 tests.

## Phase 2 — Campaigns per shop, and audiences as rules

**Schema (migration 0054):**
- `message_audiences`: saved audiences, each a name, a description and a rule tree.
- The Clothes Shop's buttons are set to its pink.

**Sending as a shop:**
- Every campaign has a shop. When none is chosen, the campaign goes out as the
  main shop, which is the shop at `STOREFRONT_BASE_URL`.
- An email sent as a shop takes these from the shop:
  - its name at the top, or its logo;
  - its link and button colours, and its footer note;
  - its web address in every link, including the unsubscribe and preferences
    links and the List-Unsubscribe header;
  - its From name, address and Reply-To.
- The shop's From address is used only when it is on the same domain as
  `EMAIL_FROM_ADDRESS`, the domain authenticated with SendGrid. Otherwise the
  main From address is used, and the shop's address becomes the Reply-To.
- Mail with no shop (order mail, automations) looks as before. It takes its
  look only from the shop at `STOREFRONT_BASE_URL`, so its links never move to
  another web address.
- An A/B variant goes out as the same shop as its campaign. If the campaign's
  shop changes, the variant's changes with it.
- The audience leaves out people who opted out of the campaign's shop. The
  preview counts them under `brand_opt_out`.

**Unsubscribe and preferences (SPEC 5.4):**
- A shop's links end in the shop's slug: `/email/u/<token>/<shop>`.
- The page offers two choices: **"Stop emails from <shop>"**, which is a
  per-shop opt-out, and **"Stop all CleverDeals marketing email"**.
- Gmail's one-click unsubscribe on a shop's email opts the person out of that
  shop only. Links in emails sent before this change stop all marketing, as
  they always did.
- The preferences page lists each active shop with a tick box. Unticking a
  shop opts the person out of it.
- No storefront change was needed: both shops already pass `/email/*` through
  to the API.

**Audiences (SPEC 5.5):**
- A segment is either the flat form it always was or a rule tree, with groups
  `all`, `any` and `none` and the rules listed in `docs/email/MCP.md`.
- A tree compiles to one parameterised SQL condition. The gate runs after the
  rules, as before.
- A saved audience can be used inside another tree with `{"audience": "<name>"}`.
- When an audience is saved, it is checked for unknown shops and for an
  audience that includes itself, whether by name or by id.
- An audience can't be deleted while another audience uses it.

**Admin (Messaging):**
- **Audiences** tab: a builder with rows to include and rows to leave out
  (bought from, any link with, list, interest, saved audience, last order,
  engagement, trade, consent), a JSON editor for anything deeper, and a live
  count with the reasons people were left out.
- **Shops and lists** tab: edit each shop and add a shop for a sales channel
  that has none. The tab also shows each list's usual shop and the send mode
  of each channel.
- **Campaign page:** a "Sent as" shop picker, and the audience builder in
  place of the old fixed fields.
- **Contact page:** a "Shops and channels" card showing consent on each
  channel, addresses and links to each shop, with a per-shop opt-out tick box.
- **Routes:** `/api/v1/messaging/*` (shops, channels, lists, rules, audiences,
  contacts). The Claude connector reaches them through `admin_request`.

**Claude (MCP):**
- `shop` on `email_create_campaign`, `email_update_campaign` and
  `email_preview_segment`.
- Rule trees in `segment`.
- New tools:
  - `email_list_shops`;
  - `email_list_audiences`;
  - `email_save_audience`;
  - `email_delete_audience`;
  - `email_set_shop_opt_out`.

**Not built:**
- A product picker per shop: the campaign editor has no product picker, as
  blocks take links and text. It will come with the per-shop digest in phase 3.

**Tests:**
- `src/modules/messaging/campaigns-per-shop.test.ts` (25) covers:
  - rule trees, including "customers of A who never bought from B" and "of A
    and B who never used C";
  - saved audiences and their checks;
  - rendering per shop and the render cache;
  - From identity;
  - the sender;
  - a campaign's shop and its variant;
  - opt-outs in the audience;
  - unsubscribe and preferences per shop;
  - the admin routes;
  - the MCP tools.
- `apps/web/src/features/messaging/audience-builder.test.ts` covers the
  builder's rows.
- The MCP test calls the new tools.

**After deploying:** nothing to run. Check **Messaging → Shops and lists**:
- the Clothes Shop's web address;
- each list's usual shop.
