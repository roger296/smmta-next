# Messaging: several shops, several channels — specification

Status: **draft for Roger's review** (30 Nov 2026). Nothing here is built yet.

Today the email system (`apps/api/src/modules/email`, guide `docs/email/`)
serves one shop over one channel. This spec turns it into the messaging system
for every CleverDeals shop, present and future, over email now and SMS and
WhatsApp next, without moving or risking anything email already does.

## 1. Goals

1. **Each shop sends its own campaigns with its own content.** A campaign
   belongs to one shop: its From name, design, links, products and reports.
2. **One combined customer list**, so any shop can cross-sell to customers of
   another, and so one person is one contact however many shops they use.
3. **A new shop is settings, not code**: add the shop in the admin, give its
   storefront key, done.
4. **Email, SMS and WhatsApp**, each with its own customer consent and its own
   go-live switch. Agreeing to one channel never implies another.
5. **Audiences of any shape**: any combination of shops, lists, purchases and
   behaviour (*customers of A and B who never used C*), built in the admin or by
   asking Claude, previewed before sending.
6. **Lists are independent of shops.** A list has a usual shop, but any shop
   can send to any list.

## 2. Decisions (Roger, 30 Nov 2026)

| # | Decision |
| --- | --- |
| D1 | One CleverDeals-wide consent **per channel** (email, SMS, WhatsApp), with **per-shop opt-outs**. |
| D2 | From names carry the CleverDeals prefix: **CleverDeals Filament Shop**, **CleverDeals Clothes Shop**. All email sends from `sales@cleverdeals.net` to begin with. |
| D3 | Lists: Maki and CD Web Signups usually go with the Filament Shop, Friends with the Clothes Shop, BWC with none. **Any shop may send to any list.** |
| D4 | **Twilio** for SMS and WhatsApp. |
| D5 | Phone numbers already held (shop delivery addresses) are **stored, flagged "no consent"**: usable for order texts once SMS is live, never for marketing. |
| D6 | **Separate approval per channel**: customer consent per channel (D1), and a separate go-live switch and campaign approval per channel (section 7). |

## 3. Words used here

- **Shop** (brand): a storefront that sends messages under its own name. Stored
  against the existing `channels` row (`filament-store`, `clothes-shop`).
- **Channel**: how a message travels: `email`, `sms` or `whatsapp`. (Not to be
  confused with the sales `channels` table; in code the type is
  `MessageChannel`.)
- **Contact**: one person. Today a row of `email_contacts`; the table keeps its
  name (renaming it would touch most of the email module for no gain).
- **Address**: one way to reach a contact on one channel: an email address or
  a phone number (E.164, e.g. `+447700900123`).

## 4. Data model

### 4.1 Shops — new `message_brands`

One row per shop, keyed to its sales channel.

| Column | Example |
| --- | --- |
| `channel_id` (unique, FK `channels`) | the `filament-store` row |
| `display_name` | CleverDeals Filament Shop |
| `from_name` | CleverDeals Filament Shop |
| `from_email`, `reply_to` | `sales@cleverdeals.net` |
| `base_url` | `https://filament.cleverdeals.net` |
| `logo_url`, `theme` (JSON: colours, button style) | used by the email layout |
| `footer_note` | one line under the company details |
| `digest_enabled`, `digest_kind` | `materials` (filament) / `categories` (clothes) |
| `sms_sender`, `whatsapp_sender` | Twilio sender per shop, later (section 8) |
| `is_active` | |

`STOREFRONT_BASE_URL` and the `from_name` setting stay as the fallback for mail
that belongs to no shop.

### 4.2 Which shop a person came from

- **Record the shop at the source.** New nullable column `sales_channel_id`
  (FK `channels`) on `customer_orders`, `newsletter_subscribers`,
  `stock_notifications` and `email_carts`, set from the calling storefront's API
  key (`api_keys.channel_id`). Prerequisite: both storefront keys have their
  `channel_id` set (CLAUDE.md notes the filament key may not yet).
- **New `contact_brands`** — one row per (contact, shop):
  `first_seen_at`, `via` (`order` / `signup` / `back_in_stock` / `import` /
  `admin`), `is_customer`, `order_count`, `last_order_at`.
  Kept current by the existing order and sign-up hooks; filled once from
  history by a backfill script (orders by their recorded shop; older orders
  without one by the products they contain).

### 4.3 Addresses — new `contact_addresses`

| Column | Notes |
| --- | --- |
| `contact_id` | |
| `channel` | `email` / `sms` / `whatsapp` |
| `address` | normalised: lower-case email, or E.164 phone |
| `is_primary` | one primary per contact and channel |
| `deliverability` | `ok` / `soft_bounce` / `hard_bounce` / `invalid` / `blocked` |
| `source`, `verified_at` | where the number came from; when it was confirmed |

Unique on (`channel`, `address`). **Email keeps living on `email_contacts.email`**
in this phase (with a matching `contact_addresses` row written alongside, so new
code reads one place); moving email fully into this table is later, optional
work. A contact with a phone but no email (an SMS-only sign-up) needs
`email_contacts.email` to become nullable — that change belongs to the SMS phase
(section 8), not the foundation.

### 4.4 Consent per channel (D1, D6)

- **Email consent stays exactly where it is**: `email_contacts.marketing_status`
  (`all` / `transactional_only` / `never`), changed only through
  `ContactsService.setMarketingStatus`, logged first in `email_consent_events`,
  guarded by the existing trigger. Nothing about it moves.
- **New `contact_channel_consent`** for `sms` and `whatsapp`: one row per
  (contact, channel) with `status` — `none` (no consent; the default, and D5's
  flag), `all`, `transactional_only`, `never` — plus `changed_at`, `source`,
  `evidence`.
- **SMS and WhatsApp consent changes are logged in `contact_consent_events`**
  (append-only, same trigger rule as email: no consent row changes without its
  event in the same transaction). *Built differently from the first draft,
  which put a `channel` column on `email_consent_events`: that log's statuses
  have no `none`, which phone numbers from orders need (D5), so email keeps its
  log untouched and the other channels have their own with the same guards.*
- **Per-shop opt-outs — new `contact_brand_optouts`** (contact, shop, channel,
  at, source). Consent is CleverDeals-wide; this records "not from this shop on
  this channel". The preferences page shows a switch per shop per channel.
- **What a status allows**, per channel: `all` = marketing and service;
  `transactional_only` = order and requested service messages; `none` = order
  messages only where the law allows (an SMS dispatch notice to the number given
  for delivery), never marketing; `never` = nothing but legally required order
  messages.

### 4.5 Lists

New `contact_lists` registry: `name`, `default_brand_id` (nullable), `notes`.
`email_contacts.lists` stays as the tags. `default_brand_id` is only a
suggestion when building a campaign (D3: any shop may target any list).
Seeded: Maki → Filament Shop, CD Web Signups → Filament Shop, Friends → Clothes
Shop, BWC → none.

### 4.6 Campaigns and sends

- `email_campaigns` gains `brand_id` (required for new campaigns; existing ones
  backfilled to the Filament Shop) and `channel` (default `email`).
- `email_sends` gains `channel` (default `email`), `brand_id` and `address`
  (the address used, so a later change of number doesn't rewrite history).
  `sendgrid_message_id` is joined by a channel-neutral `provider_message_id`.
- `email_events` gains `channel`, so Twilio delivery receipts and STOP replies
  land in the same event log as SendGrid events.

Table names stay `email_*` in this phase; the code calls them through a
`messages` module whose names are channel-neutral.

## 5. Behaviour

### 5.1 The gate

`canSend(contact, { channel, class, kind, brand })` — the existing gate, with:

1. Consent for **that channel** (section 4.4), then the per-shop opt-out for
   that shop and channel.
2. Deliverability of **that address**.
3. Channel rules: email as today (send window, unengaged rule); SMS a quiet
   window, default 09:00–20:00 UK, no marketing on Sundays (setting);
   WhatsApp only pre-approved templates outside a customer's 24-hour reply
   window.
4. **The marketing gap and pause apply across all channels and shops**: one
   person gets at most one marketing message in the gap, however many shops and
   channels could reach them.

### 5.2 Campaigns

- Building a campaign starts with **shop** and **channel**.
- The shop sets the From name, design, link base, UTM source and the product
  picker (only products offered on that shop's sales channel, via
  `product_channels`).
- Audience: a rule tree (section 5.5) — any combination of shops, lists,
  purchases, interests, engagement and consent, nested with *all of* / *any
  of* / *none of*, saved and reused by name.
- Content per channel: email = blocks (today); SMS = text with a counted
  length, one tracked short link and "Reply STOP to opt out" added
  automatically; WhatsApp = an approved template chosen from a list, with its
  fill-ins.

### 5.3 Digest and automations

- The weekly digest becomes one per shop with `digest_enabled`; each picks
  only its own products. Filament keeps material interests; clothes uses
  category interests (`category:<id>` keys already exist) and new arrivals.
  A contact gets a shop's digest if they're connected to that shop and haven't
  opted out of it.
- Abandoned basket: the basket's shop. Welcome: the sign-up's shop.
  Post-purchase and review requests: the order's shop. Replenishment: Filament
  Shop only. Back in stock: the shop the request came from.

### 5.4 Unsubscribe and preferences

- The unsubscribe link in a shop's message offers **"Stop emails from
  CleverDeals Filament Shop"** and **"Stop all CleverDeals marketing email"**.
- The preferences page lists each channel the person has an address for, and
  under it each shop, with switches.
- SMS: replying **STOP** withdraws SMS consent (Twilio handles the standard
  keywords; we record the event). WhatsApp: blocking or "stop" withdraws
  WhatsApp consent.

### 5.5 Audiences: rules that combine

A campaign's audience is a **rule tree**, not a fixed set of filters, so any
question of the kind *"filament customers who have never bought from the clothes
shop"* or *"customers of both the clothes and the filament shop who have never
used the wine shop"* is one audience.

**Groups**: `all` (and), `any` (or), `none` (not), nested to any depth.

**Rules** (each one row-level, true or false for a contact):

| Rule | Example |
| --- | --- |
| `customer_of` shop, optional `since` / `before`, `min_orders`, `min_spend` | customer of the Filament Shop in the last 12 months, 2+ orders |
| `connected_to` shop (any link: order, sign-up, back-in-stock, import) | "has used the wine shop" |
| `on_list` | Maki |
| `bought` product / product group / category / material, optional dates | bought PETG; bought from Clothes → Hoodies |
| `interested_in` interest key (decayed score, as today) | `material:pla` |
| `last_order` older than / within N days (overall or per shop) | lapsed 90 days |
| `engaged` click or open within N days, `channel` | clicked an email in 60 days |
| `has_address` / `consent` per channel | has an SMS number with SMS consent |
| `received_campaign` / `not_received_campaign` | not sent last week's offer |
| `trade`, `source`, `contact_ids` | as today |

The two examples:

```json
{ "all": [ { "customer_of": "filament-store" } ],
  "none": [ { "customer_of": "clothes-shop" } ] }

{ "all":  [ { "customer_of": "clothes-shop" }, { "customer_of": "filament-store" } ],
  "none": [ { "connected_to": "wine-shop" } ] }
```

(For "customers of the clothes **or** the filament shop", put the two
`customer_of` rules under `any`.)

**How it runs**: the tree is validated (zod) and compiled to one parameterised
SQL query over contacts, `contact_brands`, orders and lists — never raw SQL from
a user or from Claude. The channel gate (5.1) is applied on top, so an audience
can only shrink to the people a message may legally reach.

**Saved audiences**: a tree can be saved with a name ("Filament, not clothes")
and reused by any campaign or automation; it is re-evaluated when the campaign
sends, so newcomers are included.

**Preview** (admin and MCP): the count before the gate, the count after it,
why people were excluded (no consent, opted out of this shop, bounced, marketing
gap…), and 10 masked samples.

**Through the Claude connector**: ask in plain English — *"draft a Clothes
Shop email to filament customers who've never bought clothes"* — and Claude
writes the tree, calls `email_preview_segment` (extended to rule trees) to show
you the counts and exclusions, saves it if you want, and drafts the campaign.
The approval rules don't change: a marketing campaign over the threshold waits
for a person, per channel (section 7).

**In the admin**: a rule builder (add rule, add group, all/any/none), the live
count beside it, and the saved audiences list.

The existing flat segment (`interests_any`, `lists_any`, `last_order_within_days`
…) keeps working: it is read as an `all` group of the matching rules.

### 5.6 Reports

Every report can be split by shop and by channel; sales credited to a message
use the order's recorded shop.

## 6. Admin

- **Messaging → Shops**: list and edit shops (section 4.1); "Add shop" picks a
  sales channel and fills the rest.
- **Campaigns**: shop and channel first; audience from the rule builder or a
  saved audience (5.5).
- **Audiences**: saved rule trees with their live counts.
- **Contacts**: each contact shows addresses per channel, consent per channel,
  shops connected, per-shop opt-outs, lists.
- **Lists**: names, contact counts, usual shop.
- **MCP tools** (`docs/email/MCP.md`): `brand` and `channel` on campaign tools;
  rule-tree audiences on `email_preview_segment` and campaign tools, plus
  `email_save_audience` / `email_list_audiences`; contact tools show per-channel
  consent. Approval rules per channel (7).

## 7. Approval and go-live per channel (D6)

- **Switch per channel**: `EMAIL_SEND_MODE` (exists), new `SMS_SEND_MODE` and
  `WHATSAPP_SEND_MODE` — unset (refuses to send) / `sandbox` / `allowlist`
  (test numbers in `SMS_TEST_ALLOWLIST`, `WHATSAPP_TEST_ALLOWLIST`) / `live`.
  Ship unset. Only a person sets `live`.
- **Campaign approval per channel**: the approval threshold is a setting per
  channel; an SMS version of an approved email campaign needs its own approval.
- **Consent capture** is per channel: separate, unticked boxes at sign-up and
  checkout ("Email me offers", "Text me offers", "Message me on WhatsApp"),
  each wording naming CleverDeals shops, each stored with its evidence.

## 8. Twilio (D4) — SMS and WhatsApp phases

- One Twilio account; a Messaging Service per shop (sender pool, STOP handling,
  status callbacks). A UK long number or short code is needed for two-way STOP;
  an alphanumeric sender ("CLEVERDEALS") is one-way only.
- WhatsApp through Twilio's WhatsApp senders; templates registered with Meta
  per shop and category (marketing / utility).
- Inbound webhook `POST /api/webhooks/twilio`, signature-checked
  (`X-Twilio-Signature`), for delivery status and STOP / START replies.
- Secrets: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (env, never in the DB).
- These phases also make `email_contacts.email` nullable for phone-only
  contacts (4.3).

## 9. Order of work

| Phase | What | Visible to customers |
| --- | --- | --- |
| 1. Foundation | 4.1–4.6 schema; record the shop on orders / sign-ups / back-in-stock / baskets; backfill `contact_brands`, addresses (with D5's "no consent" flag) and lists; gate takes channel and shop; send mode per channel (SMS, WhatsApp unset) | No |
| 2. Campaigns per shop | 5.2 for email; audience rule trees, saved audiences and the extended preview (5.5), in the admin and MCP; shop branding in the layout; product picker per shop; customer-of filters; per-shop preferences and unsubscribe (5.4); Messaging → Shops | Yes — the Clothes Shop can send its own campaigns |
| 3. Digest, automations, reports per shop | 5.3, 5.6 | Yes |
| 4. SMS | Twilio SMS transport, consent boxes, STOP, quiet hours, `SMS_SEND_MODE` | After Roger's go-live |
| 5. WhatsApp | Twilio WhatsApp transport, templates, consent boxes, `WHATSAPP_SEND_MODE` | After Roger's go-live |

Each phase is its own PR, with its own migration, tests and doc updates, and
leaves email working exactly as before for anything it doesn't touch.

## 10. Risks and how they're handled

- **Consent mistakes are the expensive kind.** Every consent row change goes
  through one service, logged first, trigger-guarded (as email today); phone
  numbers from orders start at `none` (D5); nothing defaults to `all`.
- **Double messaging across shops.** One marketing gap per person across all
  shops and channels (5.1).
- **Old orders with no recorded shop.** Backfill infers the shop from the
  products ordered; anything ambiguous stays unassigned and is counted in the
  script's report.
- **Cross-selling the Friends list.** Those people signed up for clothing;
  sign-up wording for new contacts names CleverDeals shops, and cross-sell
  campaigns to older lists are worth a quick PECR check first.
- **Sending reputation.** One sending domain to start (D2); SPF/DKIM for
  `cleverdeals.net` before volume.
