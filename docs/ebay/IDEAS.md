# eBay integration — ideas

Improvements noticed during the build and deliberately not built (runbook D11, decision B28).

- When order import creates a new eBay customer, check the inbox for an earlier MARKETPLACE_ACCOUNT_DELETION notice for that username and flag the customer at once (section 2).
- Fill `channel_accounts.external_user_id` at connect time from the Identity API (`getUser`), so revocation notices match the exact account (section 2).

