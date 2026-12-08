/**
 * The eBay integration end to end against the in-memory fake eBay (runbook
 * section 11). Nothing leaves the machine: the fake is installed before the
 * first step, whatever the eBay keys in the environment say.
 *
 * Run against a freshly migrated database (never production data: it creates
 * and then removes its own channel, products, supplier and orders):
 *
 *   DATABASE_URL=postgresql://.../filament_test JWT_SECRET=... \
 *     npx tsx apps/api/scripts/ebay/e2e-fake.ts [--keep]
 *
 * Prints one line per step and exits non-zero on the first failure.
 */
import { buildApp } from '../../src/app.js';
import { runE2eFlow } from '../../src/modules/ebay/e2e-flow.js';
import { closeDatabase } from '../../src/config/database.js';

async function main() {
  const keep = process.argv.includes('--keep');
  const app = await buildApp();
  await app.ready();
  try {
    const steps = await runE2eFlow(app, { keep, log: (s) => console.log(`✓ ${s.step.padEnd(18)} ${s.detail}`) });
    console.log(`\nAll ${steps.length} steps passed.`);
  } finally {
    await app.close();
    await closeDatabase().catch(() => {});
  }
}

main().catch((err) => {
  console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
