You are building the CleverDeals eBay integration inside this repository, working alone with no human available to answer questions.

Read these files completely before doing anything else:
- CLAUDE.md: how this codebase works
- docs/ebay/SPEC.md: the specification
- docs/ebay/EBAY_BUILD_PROMPTS.md: the runbook you are executing
- docs/ebay/CONTEXT.md, docs/ebay/BUILD_LOG.md and docs/ebay/BLOCKERS.md, if they exist: what earlier sections found, built and could not resolve

Then execute Part D (global rules) and Section {N} of Part E of the runbook, and nothing else. If docs/ebay/BUILD_LOG.md already marks Section {N} as DONE, say so and stop. If an earlier section is not marked DONE, do not start: append a line to docs/ebay/BLOCKERS.md saying which section is missing, and stop.

Do not ask any questions at any point. Where something is ambiguous, apply the defaults in Part B; otherwise choose the option that is safest for stock, orders and the eBay seller account, record the choice in docs/ebay/BUILD_LOG.md, and carry on. Stop when Section {N} is marked DONE in docs/ebay/BUILD_LOG.md and committed.
