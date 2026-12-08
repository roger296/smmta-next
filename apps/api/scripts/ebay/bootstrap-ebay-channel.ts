/**
 * Makes sure the `ebay-uk` channel exists and carries the UK site profile.
 * Safe to run any number of times.
 *
 *   DATABASE_URL=... npx tsx apps/api/scripts/ebay/bootstrap-ebay-channel.ts
 */
import 'dotenv/config';
import { ensureEbayChannel } from '../../src/modules/ebay/bootstrap.js';
import { closeDatabase } from '../../src/config/database.js';

const res = await ensureEbayChannel();
console.log(
  res.created
    ? `Created the ebay-uk channel (${res.id}) with the UK site profile.`
    : res.profileAdded
      ? `Added the UK site profile to the ebay-uk channel (${res.id}).`
      : `The ebay-uk channel (${res.id}) already has a site profile; nothing changed.`,
);
if (res.rulesSeeded) console.log(`Seeded ${res.rulesSeeded} default listing rule(s). No scope entries: nothing is listed until you include products.`);
await closeDatabase();
