# eBay integration — runbook

How to run the eBay integration day to day. What it does and why is in `SPEC.md`; how it was built is in `BUILD_LOG.md`; known gaps are in `BLOCKERS.md`.

Everything is under **Integrations → eBay** in the admin. Each screen is backed by a route under `/api/v1/ebay/*`, so the Claude connector can do the same: `admin_ebay_status`, `admin_ebay_listings`, `admin_ebay_order_errors`, and `admin_get` / `admin_request` for the rest.

## The switches

Each one is set in `apps/api/.env`. A change takes effect when the API and the worker restart. They all ship off.

| Switch | Off (default) | On |
| --- | --- | --- |
| `EBAY_ENV` | `sandbox` | `production`: only a person sets this |
| `EBAY_LISTING_MODE` | empty: listing jobs refuse to run | `dry-run`: everything except the call to eBay, which goes in the sync log. `live`: real listings |
| `EBAY_STOCK_PUSH_ENABLED` | no quantity or price updates | quantity falls go out within the minute; rises go out on the hourly reconcile |
| `EBAY_ORDER_IMPORT_ENABLED` | webhooks are stored, not processed; no poll | orders come in by webhook, and every 5 minutes by poll |
| `EBAY_FULFILMENT_PUSH_ENABLED` | no tracking sent | tracking is sent on dispatch |
| `EBAY_CANCEL_AUTO_APPROVE` | every buyer cancellation request is held for a person | a request is approved automatically when nothing has been picked, labelled or sent to a supplier |

The Connection screen shows the state of each switch.

**Pause everything** (Connection screen) stops every call that changes something on eBay: listings, stock, tracking, cancellations and notification set-up. It takes effect at once and needs no restart. Orders are still imported while paused. **Resume** starts them again. Anything held back is sent once allowed: tracking by the hourly sweep, quantities by the hourly reconcile.

## 1. Connect

1. On developer.ebay.com, create the keyset. Under **User Tokens**, add a redirect URL name (RuName) whose accept URL is `https://<admin host>/api/ebay/oauth/callback`.
2. Put `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET` and `EBAY_RU_NAME` in `apps/api/.env`, then restart the API and the worker. While the client ID is empty, an in-memory fake eBay is used and nothing leaves the server.
3. Make sure the channel exists. This is safe to run again:
   ```bash
   DATABASE_URL=... npx tsx apps/api/scripts/ebay/bootstrap-ebay-channel.ts
   ```
4. **Integrations → eBay → Connection → Connect to eBay.** Sign in to eBay as the seller and grant access. You come back to the Connection screen showing **Connected**, the account name and when the authorisation expires (about 18 months).
5. Choose the **Payment** and **Returns** policies. They are made in Seller Hub; the integration only picks them.
6. Press **Create stock locations on eBay** once. This creates the warehouse and one location per drop-ship supplier on eBay.
7. Check **Couriers**. It maps our courier names to eBay's carrier codes and is seeded with the couriers we use. Confirm the codes against eBay's list (see `BLOCKERS.md` B-8.1).

## 2. Set up notifications

1. Put `EBAY_VERIFICATION_TOKEN` (32–80 characters, letters, digits, `_` and `-`) and `EBAY_WEBHOOK_PUBLIC_URL` (`https://<admin host>/api/webhooks/ebay`, exactly as eBay will call it) in `.env`, then restart.
2. **Connection → Notifications → Set up notifications.** This creates the destination and subscribes to the order, cancellation, return, inquiry and revocation topics. Account deletion is set in the developer portal, using the same URL and token. Pressing the button again is harmless.
3. The inbox on the same card (and on Activity) lists every event received: topic, status and attempts.

## 3. Enter delivery costs

**Integrations → eBay → Delivery costs.**

- **Warehouse**: one row per weight band, up to a maximum weight, with its cost (and the cost for each further item, if any).
- **Suppliers**: one row per drop-ship supplier, with the cost of one parcel from them.
- **Push every cost to eBay** makes or updates one eBay postage policy per row. Each listing is then given the policy that matches where it ships from and how heavy it is. A product heavier than the top band is **Not ready** until a band covers it.

## 4. Map a category

**Integrations → eBay → Categories and specifics.**

1. Pick one of our categories. eBay suggests categories from its name; accept one, or search.
2. The required item specifics for that eBay category are listed. Set defaults for any our products cannot supply, such as *Brand* or *Department*.
3. Map sizes: our size values to eBay's accepted ones, for clothing.

A product in an unmapped category is **Not ready** ("category not mapped").

## 5. Set the scope

**Integrations → eBay → Scope and rules.**

- **Scope** decides what is considered for eBay: include or exclude everything, a category, a brand, a supplier, a group or a single product. The most specific entry wins.
- **Rules** decide which products in scope are listed (minimum stock, minimum margin and so on).
- Always press **Preview** before **Save**. It shows how many products the change adds and removes.
- A product or group page also has an eBay panel: **Automatic** (the rules decide), **Always** or **Never**, a quantity cap, and **List now**.

The hourly check (at :05) lists and ends listings to match. **Check now** on the Listings screen runs it at once.

## 6. Read Not ready

**Integrations → eBay → Not ready** groups products that pass the rules but fail a check, with the reason. Each reason is a link to the page that fixes it:

- category not mapped, missing item specific, size not mapped: Categories and specifics
- no image, title too long, no weight, no barcode: the product page
- no delivery cost: Delivery costs
- supplier stock too old: the supplier's poll (Suppliers)
- below margin: price or cost (the margin floor is a channel setting)

A live listing that becomes Not ready is ended, and is listed again once it is fixed.

## 7. Listings and stock

**Integrations → eBay → Listings** shows each listing's status, its quantity (*last sent to eBay* / *what we would send now*; a difference is shown in red and goes out on the next sync), price, delivery cost, last sync and last problem, with a link to the item on eBay.

- **Sync now** sends a listing's quantity and price at once.
- Tick rows for the **bulk actions**: Sync now, List now, End (which also sets the products to Never, so the hourly check does not list them again), or Set mode.
- Quantity falls (a sale anywhere, an allocation, a write-off, a supplier poll) go to eBay within a minute. Rises wait for the hourly reconcile at :25.
- The nightly check at 03:30 reads eBay back, corrects any difference, and raises an alert. It also alerts when eBay has ended or blocked a listing.

## 8. Orders, tracking and cancellations

- eBay orders arrive allocated, with supplier orders for drop-ship lines, and show **eBay** as the source. The order page's eBay card shows the eBay order number, the dispatch-by date, tracking for each parcel, and **Cancel on eBay**.
- **Order errors** lists eBay orders that could not be imported, with the reason (usually an unknown SKU). Fix the cause, then **Retry**, or **Mark resolved** if it was dealt with by hand.
- Shipping an eBay order sends its courier and tracking number to eBay, one entry per parcel, including supplier parcels. With no tracking number nothing is sent, the order gets a note and an alert is raised: add the number and press **Send again** on the eBay card.
- A buyer's cancellation request is approved and the order cancelled here when nothing has moved and automatic approval is on. Otherwise the order is **held**, and an alert is raised then and again after 24 hours. Answer the request in Seller Hub: once eBay reports it completed, the order is cancelled here; once declined, the hold is lifted. Released stock goes back to eBay on the next hourly reconcile.
- **Cancel on eBay** warns that an out-of-stock cancellation counts against the seller rating, asks for a reason, then cancels on eBay and here.
- Returns and item-not-received cases are handled in Seller Hub for now. Each one adds a note to the order and raises an alert.

## 9. Alerts and Activity

**Integrations → eBay → Activity**:

- **Waiting for you**: open alerts. Each is emailed once to `EBAY_ALERT_EMAIL` (else `SUPPLIER_ORDER_ALERT_EMAIL`); the same problem again only raises its count. **Mark dealt with** closes one by hand. Most also close by themselves when the cause goes.
- **eBay calls**: every call to eBay, newest first, filtered by result (choose *Failures and unknown outcomes*), operation, listing or order. Click a row to see what was sent and received; secrets and buyer details are removed.
- **Notifications**: the webhook inbox.

The alerts: an order not imported after three attempts; a cancellation waiting (and its 24-hour reminder); an order within 24 hours of dispatch-by and not shipped; authorisation withdrawn or expiring within 30 days; no successful order poll for 30 minutes; differences found by the nightly check; a listing eBay refused, ended or blocked; tracking missing or refused; a stock problem on an imported order; a cancellation after invoicing or dispatch.

The daily digest (Digest page) has an eBay block: orders, listings added and ended, errors, the overnight check, and what is waiting.

## 10. Replay a notification

Connection or Activity → **Notifications**: filter by topic or status, then **Replay** a row to process it again.

- Rows stored while order import was off are **held**. They are replayed automatically by the next order poll once import is on.
- A cancellation that arrived before its order is held, and replayed automatically when the order is imported.
- A **processed** row is replayed only if you choose to; doing so is harmless, because every action checks the current state first.

## 11. Reconnect after expiry or revocation

- Thirty days before the authorisation expires, an alert is raised and the Connection screen shows **Authorisation expiring soon**. Press **Reconnect to eBay** and grant access again. Nothing else changes.
- If the seller withdraws access in eBay (or eBay revokes it), the channel is paused and the screen shows **Authorisation withdrawn**. Reconnect, check the account name, then press **Resume**.
- After reconnecting, open Activity and filter *Failures and unknown outcomes* to see anything that failed while disconnected. Quantities are put right by the next reconcile; tracking by the hourly sweep; orders by the next poll (it looks back 30 minutes past its last clean run).

## When something looks wrong

| Symptom | Look at | Usually |
| --- | --- | --- |
| eBay orders not arriving | Activity (operation `getOrders`), the "no successful order poll" alert | the worker is down, `EBAY_ORDER_IMPORT_ENABLED` is off, or the authorisation expired |
| Quantity on eBay too high | Listings (red quantity), Activity (`bulkUpdatePriceQuantity`) | stock push off or paused; Sync now |
| A product never lists | Not ready; the product page's eBay panel | a check fails, or scope or rules leave it out |
| Tracking missing on eBay | the order's eBay card | no tracking number, an unmapped courier was refused, or the switch is off |
| An "unknown outcome" row | Activity | nothing to do: the next run reads eBay back before sending again |
