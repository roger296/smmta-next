# eBay integration — ideas

Improvements noticed during the build and deliberately not built (runbook D11, decision B28).

- When order import creates a new eBay customer, check the inbox for an earlier MARKETPLACE_ACCOUNT_DELETION notice for that username and flag the customer at once (section 2).
- Fill `channel_accounts.external_user_id` at connect time from the Identity API (`getUser`), so revocation notices match the exact account (section 2).

- A free-postage option for a weight band or supplier (cost 0, shown as free postage on eBay), with the readiness check still requiring a row (section 3).
- Withdraw (delete) the eBay postage policy when a delivery cost row is removed, once no listing uses it (section 3).

- A "Convert to one listing" action for a group whose members are listed singly: end the singles and list the group as variations, keeping the old item numbers in a note (section 5).
- Show variants held back from a group listing (unmapped size, price outside the rules) in the Not ready list with their reasons (section 5).


- Stock pushes make one `bulkUpdatePriceQuantity` call per listing (so each call's sync-log row is one listing's). For many changed single listings, batching up to 25 SKUs across listings would cut calls by up to 25 times; the daily limit is far from reached today (section 11 load test: 50 changed listings, 50 calls).
- The full evaluate pass took about 51 s for 100,000 products. If the catalogue grows past a few hundred thousand, run the nightly full pass in pages across the hour (section 11).
