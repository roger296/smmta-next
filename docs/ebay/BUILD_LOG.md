# eBay integration — build log

Branch: `feat/ebay-integration` (created from `main` at `9e4ae3f`; pushes to it succeed from this cloud session).

Environment for this run: a cloud VM with no Docker daemon, so Postgres 16 runs as the system service (`service postgresql start`) with role `smmta`, databases `smmta_next` and `filament_test`. No eBay credentials are present (decision B27): every test uses the fake.

## Section 0 - Discovery, baseline and reference - DONE 2026-12-07T08:22:25Z
Built:
- docs/ebay/CONTEXT.md (codebase survey, baseline, reference list), BUILD_LOG.md, BLOCKERS.md, IDEAS.md
- docs/ebay/reference/: Inventory, Fulfillment, Account v1/v2, Notification, Taxonomy, Metadata, Media OpenAPI documents; eBay_Graph.graphqls (Cancellation API); six notification topic payloads
- EBAY_* keys in apps/api/src/config/env.ts (strict booleans, enums with empty = unset) and .env.example
- Folders apps/api/src/integrations/ebay, src/modules/ebay, scripts/ebay, test/fixtures/ebay with READMEs; `npm run test:ebay`
Decisions taken:
- The eBay switches use a strict boolean parser that fails the boot on an unrecognised value ("refusing unknown values"), unlike envBool, which falls back to the default.
- No Docker daemon in this VM: Postgres 16 runs as the system service with role smmta.
- The gate is judged with `turbo run typecheck lint:ts test --continue` against the recorded baseline, because the baseline itself fails (BLOCKERS B-0.1).
Tests: 2 added (switch defaults; unknown values refused); gate equals baseline (6 typecheck errors and 12 OpenRouter spend-cap failures, all pre-existing); 0 skipped
Bug-fix pass: 0 found, 0 fixed
Commit: acae52b

