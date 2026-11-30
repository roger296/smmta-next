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

## Phase 3 — Digest, automations and reports per shop

No migration.

**Products a shop sells** (`modules/messaging/shop-products.ts`): the
storefront's own rule. A product is offered on a shop's sales channel when it
has a `product_channels` row for that channel, or no rows at all. Every
product a shop's email shows passes this test.

**The digest (SPEC 5.3):**
- Each active shop with **Weekly digest** switched on gets its own digest and
  its own daily new-product roll-up. Each shows only the products that shop
  sells.
- Who gets which:
  - A shop's digest goes to the people connected to it.
  - The main shop's digest also goes to people connected to no shop, so
    nobody who got the single digest before drops out.
  - If no shop is at `STOREFRONT_BASE_URL`, one digest in the house style goes
    to everyone the shops' own digests don't reach.
- A shop whose digest is by category leaves out the weekly material
  paragraphs and deals, because they are written for filament.
- Tags: `digest-<date>` for the main shop and `digest-<date>-<shop slug>` for
  the others, and the same pattern for `new-…`.
- The marketing gap still applies to each person across all shops. Someone
  connected to two shops gets one CleverDeals marketing email per gap, which
  is the D1 single consent at work. The Clothes Shop's digest ships off.

**Automations follow the shop:**

| Automation | Sends as | Products shown |
| --- | --- | --- |
| Abandoned basket | the basket's shop | — |
| Welcome | the shop the person signed up at | that shop's best-sellers |
| Post-purchase tips and review request | the order's shop | — |
| Win-back | the shop of the last order | that shop's new arrivals and best-sellers |
| Replenishment | the order's shop, only for shops that sell by material or orders with no recorded shop | — |
| Back in stock | the shop the request came from | — |
| Subscription and price drop | the main shop | only products the main shop sells |

- A review request for something that isn't filament asks "how you got on
  with your order" rather than "how it printed".
- A waiting back-in-stock email only takes more items from the same shop.

**Reports (SPEC 5.6):**
- `ReportsService.shopReport(days, now, kind?)` shows messages, engagement,
  and the orders and revenue credited to them, by shop and by channel.
- An order counts under its own recorded shop, so a filament email that sells
  clothes credits the Clothes Shop. An order with no recorded shop counts
  under the shop of the message.
- Where to see it:
  - in the admin under **Messaging → Shops and lists**;
  - at `GET /api/v1/messaging/reports`;
  - with the MCP tool `email_get_shop_report`.

**Also:**
- A flat segment can be nested inside a rule tree as it is, e.g.
  `{"none": [{"lists_any": ["BWC"]}]}`.
- Adding a second shop for a sales channel answers 409 with the shop's name,
  rather than a 500.
- The test fixtures' "unique" addresses now include a random part. Two test
  workers that loaded them in the same millisecond could hand out the same
  address.

**Tests:**
- `src/modules/messaging/shop-digest-automations.test.ts` (10) covers:
  - what a shop sells;
  - one digest per shop and who each reaches;
  - each digest's products;
  - roll-ups per shop;
  - baskets, review requests, replenishment, welcome and back in stock by shop;
  - the report crediting an order to its own shop.
- The full API suite passes on a fresh database: 1,485 tests.

**After deploying:** nothing to run. To give the Clothes Shop a digest,
switch it on in **Messaging → Shops and lists**.

## Phase 4 — SMS through Twilio (ships off)

**Nothing is sent until a person sets `SMS_SEND_MODE`.** With it unset, the
`sms-send` job logs once that it is idle and stops.

**Schema (migration 0055):** `email_campaigns.body_text`, an SMS campaign's
text.

**Settings:** `sms`, in Messaging → Settings or `email_update_settings`:
- `quiet_start` / `quiet_end` / `timezone`: 09:00–20:00 UK by default;
- `no_marketing_sunday` (default: on);
- `rate_per_minute` (30);
- `approval_threshold` (0, so every SMS marketing campaign waits for a
  person).

**Env** (api and worker, in `docker-compose.coolify.yml` and `.env.example`):
- `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`: secrets, kept in env only;
- `TWILIO_WEBHOOK_URL`: the webhook address exactly as entered in Twilio. It
  is part of the signature.

Each storefront has `STORE_SMS_CONSENT_ENABLED` (for the Clothes Shop,
`CLOTHES_STORE_SMS_CONSENT_ENABLED`).

**Built:**
- **Twilio client** (`messaging/twilio.ts`):
  - the Messages API by fetch, with no SDK;
  - takes a Messaging Service SID (`MG…`) or a number from the shop's **SMS
    sender**;
  - checks the `X-Twilio-Signature` HMAC.
- **The SMS gate** (`messaging/sms-gate.ts`):
  - consent by class: `none`, D5's "number from a delivery address", allows an
    order text only;
  - a working number and the shop's opt-out;
  - for marketing, the marketing gap and pause shared with email, and no
    marketing on Sundays;
  - the quiet window, which delays a text and never drops it.
- **The sender** (`messaging/sms-sender.service.ts`, job `sms-send` every
  minute):
  - works the `channel = 'sms'` rows of the shared queue;
  - puts the shop's name in front of every text;
  - ends marketing texts with "Reply STOP to opt out";
  - in `sandbox`, sends nothing;
  - in `allowlist`, sends only to `SMS_TEST_ALLOWLIST`, for every class;
  - retries Twilio outages;
  - marks STOP'd, invalid and landline numbers so.
- **Webhook** `POST /api/webhooks/twilio` (and `/api/v1/…`), signature-checked:
  - records delivery reports once each, as `email_events` with channel `sms`;
  - on STOP, takes SMS marketing consent down to `transactional_only`, logged
    as `sms_keyword`, and blocks the number;
  - on START, unblocks the number but leaves consent as it is: marketing
    needs a fresh opt-in.
- **SMS campaigns** (`channel: 'sms'`, `bodyText`):
  - the audience is people with SMS consent and a working number;
  - in the admin: "New SMS campaign", a text editor with a live length and
    part count, and the text as it will be sent;
  - for Claude: `channel` and `sms_text` on the campaign tools, and
    `channel` on the preview.
  - A/B tests stay email-only.
- **Consent capture:**
  - `POST /storefront/messaging/consent` (storefront key) stores the number and
    sets SMS consent to `all` with the box's wording as evidence. Email
    consent is untouched.
  - Both checkouts have an unticked **"Text me offers from CleverDeals shops
    at the number above. Reply STOP to opt out at any time."** box. It shows
    only when `STORE_SMS_CONSENT_ENABLED=true` and a phone number was
    entered.

**Not built, on purpose:**
- `email_contacts.email` stays required (SPEC 4.3). Every way to give SMS
  consent today is at checkout, which has an email. A phone-only sign-up form
  would need that change first.
- No order or dispatch texts: the spec puts them after go-live.

**To go live with SMS (a person's steps):**
1. In Twilio, create a Messaging Service per shop with a UK long number for
   two-way STOP. Set its status callback, and its incoming-message webhook, to
   `https://<api host>/api/webhooks/twilio`.
2. Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_WEBHOOK_URL` on
   the api and worker.
3. Put the Messaging Service SID in each shop's **SMS sender** (Messaging →
   Shops and lists).
4. Set `SMS_SEND_MODE=allowlist` with your own number in `SMS_TEST_ALLOWLIST`.
   Send a test campaign and reply STOP to check the loop.
5. When it is right, set `STORE_SMS_CONSENT_ENABLED=true` on the storefronts,
   then `SMS_SEND_MODE=live`.

**Tests:**
- `src/modules/messaging/sms.test.ts` (19) covers:
  - length and wording;
  - keywords and signatures;
  - the gate table, quiet hours and Sundays;
  - the sender in each mode, with deferrals and Twilio errors;
  - the webhook: delivery, dead numbers, STOP and START;
  - the storefront consent route;
  - SMS campaigns: audience, approval and expansion.
- Each storefront's `email-capture.test.ts` covers the SMS box.
- The web app checks that its SMS length count matches the API's.

## Phase 5 — WhatsApp through Twilio (ships off)

**Nothing is sent until a person sets `WHATSAPP_SEND_MODE`.** The
`whatsapp-send` job logs once that it is idle.

**Schema (migration 0056):**
- `whatsapp_templates`: name, shop (or any shop), Twilio Content SID (HX…),
  category `marketing` / `utility`, language, wording with {{1}}… fill-ins,
  the number of fill-ins, and active.
- `contact_addresses.last_inbound_at`: when the person last messaged us,
  which opens WhatsApp's 24-hour reply window.
- `email_campaigns.template_id` and `template_variables`.

**Settings:** `whatsapp` holds `rate_per_minute` (30) and
`approval_threshold` (0, so every WhatsApp marketing campaign waits for a
person). WhatsApp follows SMS's quiet window and its no-marketing-on-Sunday
rule.

**Built:**
- **The SMS engine, extended:**
  - The same Twilio client sends `whatsapp:` addresses, as a template
    (`ContentSid` and `ContentVariables`) or as free text.
  - The same sender takes WhatsApp rows: `processWhatsAppQueue`, job
    `whatsapp-send`.
  - The same gate adds WhatsApp's rules: marketing only as an approved
    **marketing** template, and free text only inside the person's 24-hour
    reply window.
  - A switched-off or missing template is never sent.
- **Webhook:**
  - Any WhatsApp message from a person opens their reply window.
  - STOP and START work on WhatsApp's own consent and number, logged as
    `whatsapp_keyword`. A person's SMS consent is untouched.
  - Delivery reports work as for SMS.
- **Templates in the admin** (Messaging → Shops and lists): add one by its
  Content SID with its wording (the fill-ins are counted from the wording),
  or switch one off. They are also at `/api/v1/messaging/whatsapp-templates`
  and in the MCP tool `email_list_whatsapp_templates`.
- **WhatsApp campaigns** ("New WhatsApp campaign"):
  - pick a template, fill in its fill-ins, and see the wording as it will be
    sent;
  - the audience is people with WhatsApp consent and a WhatsApp number;
  - scheduling checks the template is active, of the right category, and has
    all its fill-ins;
  - for Claude: `channel: "whatsapp"`, `whatsapp_template` and
    `template_variables`.
- **Consent:**
  - Both checkouts have an unticked **"Message me offers on WhatsApp from
    CleverDeals shops at the number above. Reply STOP to opt out at any
    time."** box, behind `STORE_WHATSAPP_CONSENT_ENABLED` (for the Clothes
    Shop, `CLOTHES_STORE_WHATSAPP_CONSENT_ENABLED`).
  - It is recorded through `POST /storefront/messaging/consent`, which phase 4
    built for any channel.

**To go live with WhatsApp (a person's steps):**
1. In Twilio, register a WhatsApp sender for the business with Meta, and add
   it to each shop's Messaging Service, or note its number. Point its
   incoming-message and status webhooks at
   `https://<api host>/api/webhooks/twilio`.
2. In Twilio's Content Template Builder, create the templates (marketing and
   utility) and submit them to Meta. Once approved, add each one under
   Messaging → Shops and lists → WhatsApp templates.
3. Put the sender in each shop's **WhatsApp sender**.
4. Set `WHATSAPP_SEND_MODE=allowlist` with your own number in
   `WHATSAPP_TEST_ALLOWLIST`. Message the shop and reply STOP to check the
   loop.
5. When it is right, set `STORE_WHATSAPP_CONSENT_ENABLED=true` on the
   storefronts, then `WHATSAPP_SEND_MODE=live`.

**Tests:**
- `src/modules/messaging/whatsapp.test.ts` (11) covers:
  - Twilio's WhatsApp request;
  - the template wording with its fill-ins;
  - the WhatsApp gate;
  - the sender with templates, free text and a switched-off template;
  - the reply window and STOP;
  - templates in the admin;
  - a WhatsApp campaign from template to sends;
  - the storefront box.
- Each storefront's capture test covers the box.
