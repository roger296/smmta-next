# eBay integration — build log

Branch: `feat/ebay-integration` (created from `main` at `9e4ae3f`; pushes to it succeed from this cloud session).

Environment for this run: a cloud VM with no Docker daemon, so Postgres 16 runs as the system service (`service postgresql start`) with role `smmta`, databases `smmta_next` and `filament_test`. No eBay credentials are present (decision B27): every test uses the fake.

