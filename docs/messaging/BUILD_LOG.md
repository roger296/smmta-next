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
