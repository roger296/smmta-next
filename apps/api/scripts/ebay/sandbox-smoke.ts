/**
 * Sandbox smoke test (runbook section 11, item 7): the real eBay sandbox,
 * through the real client, with nothing stored in our database.
 *
 *   EBAY_ENV=sandbox EBAY_CLIENT_ID=... EBAY_CLIENT_SECRET=... EBAY_RU_NAME=... \
 *   EBAY_SANDBOX_REFRESH_TOKEN=... npx tsx apps/api/scripts/ebay/sandbox-smoke.ts
 *
 * Steps: mint an access token from the refresh token; read the seller's
 * policies and make sure a location exists; create one inventory item and
 * offer; publish it; change its quantity; read it back; withdraw it; delete
 * the offer. Every reply's shape is printed beside what our types expect, so
 * any difference from the fields marked `// UNVERIFIED` shows up.
 *
 * It refuses to run unless EBAY_ENV is exactly "sandbox". With any variable
 * missing it prints what is missing and exits without calling eBay.
 */
import { randomUUID } from 'node:crypto';
import { EbayAuthClient } from '../../src/integrations/ebay/ebay-auth.js';
import { EbayClient } from '../../src/integrations/ebay/ebay.client.js';
import { EBAY_SCOPES, type EbayCallContext, type EbayTokenProvider } from '../../src/integrations/ebay/ebay.types.js';
import { SITE_PROFILE_DEFAULTS, DEFAULT_MARKETPLACE_ID } from '../../src/modules/ebay/site-profile.js';

const REQUIRED = ['EBAY_CLIENT_ID', 'EBAY_CLIENT_SECRET', 'EBAY_RU_NAME', 'EBAY_SANDBOX_REFRESH_TOKEN'] as const;

function shape(v: unknown, depth = 0): unknown {
  if (v === null || typeof v !== 'object' || depth > 2) return typeof v;
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1)] : [];
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, shape(x, depth + 1)]));
}

async function main(): Promise<number> {
  if (process.env.EBAY_ENV !== 'sandbox') {
    console.error('Refusing to run: EBAY_ENV must be exactly "sandbox" for the smoke test.');
    return 2;
  }
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    console.log(`SKIPPED: the sandbox smoke test needs ${missing.join(', ')} (docs/ebay/BLOCKERS.md B-11.1). Nothing was sent to eBay.`);
    return 0;
  }

  const auth = new EbayAuthClient({ env: 'sandbox', clientId: process.env.EBAY_CLIENT_ID!, clientSecret: process.env.EBAY_CLIENT_SECRET!, ruName: process.env.EBAY_RU_NAME! });
  let access: string | null = null;
  const tokens: EbayTokenProvider = {
    getAccessToken: async () => (access ??= (await auth.refresh(process.env.EBAY_SANDBOX_REFRESH_TOKEN!, EBAY_SCOPES)).accessToken),
    forceRefresh: async () => (access = (await auth.refresh(process.env.EBAY_SANDBOX_REFRESH_TOKEN!, EBAY_SCOPES)).accessToken),
  };
  const ebay = new EbayClient({ env: 'sandbox', tokens, appToken: async () => (await auth.applicationToken()).accessToken });
  const profile = SITE_PROFILE_DEFAULTS[DEFAULT_MARKETPLACE_ID]!;
  const ctx: EbayCallContext = { accountId: 'sandbox-smoke', marketplaceId: profile.marketplaceId, contentLanguage: profile.contentLanguage };
  const step = (name: string, value: unknown) => console.log(`✓ ${name}\n  reply shape: ${JSON.stringify(shape(value))}`);

  await tokens.getAccessToken('sandbox-smoke');
  step('access token from the refresh token', { accessToken: 'string' });

  const [payment, returns, postage] = await Promise.all([ebay.listing.getPaymentPolicies(ctx), ebay.listing.getReturnPolicies(ctx), ebay.listing.getFulfillmentPolicies(ctx)]);
  step('seller policies', { payment, returns, postage });
  if (!payment[0] || !returns[0] || !postage[0]) throw new Error('The sandbox seller needs a payment, a returns and a postage policy (create them in the sandbox Seller Hub, or opt in to business policies).');

  const locationKey = 'smmta-smoke';
  if (!(await ebay.listing.getInventoryLocation(ctx, locationKey))) {
    await ebay.listing.createOrReplaceInventoryLocation(ctx, locationKey, { name: 'SMMTA smoke test', location: { address: { city: 'Hull', postalCode: 'HU1 1AA', country: profile.homeCountry } }, locationTypes: ['WAREHOUSE'], merchantLocationStatus: 'ENABLED' });
  }
  step('inventory location', await ebay.listing.getInventoryLocation(ctx, locationKey));

  const tree = await ebay.listing.getDefaultCategoryTreeId(ctx);
  const [suggestion] = await ebay.listing.getCategorySuggestions(ctx, tree, 'hoodie');
  if (!suggestion) throw new Error('No category suggestion for "hoodie"');
  const aspects = await ebay.listing.getItemAspectsForCategory(ctx, tree, suggestion.categoryId);
  step(`category ${suggestion.categoryId} (${suggestion.categoryName}) and its ${aspects.length} item specifics`, { suggestion, aspect: aspects[0] });
  const filled: Record<string, string[]> = {};
  for (const a of aspects.filter((x) => x.required)) filled[a.name] = [a.values[0] ?? (a.name === 'Brand' ? 'Unbranded' : 'Other')];

  const sku = `SMOKE-${randomUUID().slice(0, 8)}`;
  let offerId: string | null = null;
  try {
    await ebay.listing.createOrReplaceInventoryItem(ctx, sku, {
      availability: { shipToLocationAvailability: { quantity: 3 } },
      condition: 'NEW',
      product: { title: 'SMMTA sandbox smoke test hoodie - do not buy', description: 'A test listing made by the SMMTA sandbox smoke script.', aspects: filled, imageUrls: ['https://i.ebayimg.com/images/g/placeholder/s-l1600.jpg'] },
    });
    step('inventory item created', await ebay.listing.getInventoryItem(ctx, sku));
    ({ offerId } = await ebay.listing.createOffer(ctx, {
      sku,
      marketplaceId: profile.marketplaceId,
      format: 'FIXED_PRICE',
      availableQuantity: 3,
      categoryId: suggestion.categoryId,
      listingDescription: 'A test listing made by the SMMTA sandbox smoke script.',
      listingPolicies: { paymentPolicyId: payment[0].id, returnPolicyId: returns[0].id, fulfillmentPolicyId: postage[0].fulfillmentPolicyId },
      merchantLocationKey: locationKey,
      pricingSummary: { price: { value: '19.99', currency: profile.currency } },
    }));
    step('offer created', { offerId });
    const published = await ebay.listing.publishOffer(ctx, offerId!);
    step('offer published', published);
    const update = await ebay.listing.bulkUpdatePriceQuantity(ctx, [{ sku, shipToLocationAvailability: { quantity: 2 }, offers: [{ offerId: offerId!, availableQuantity: 2 }] }]);
    step('quantity changed to 2', update);
    const back = await ebay.listing.getInventoryItem(ctx, sku);
    const offers = await ebay.listing.getOffers(ctx, sku);
    step('read back', { item: back, offer: offers[0] });
    if (back?.availability?.shipToLocationAvailability?.quantity !== 2) throw new Error(`eBay shows quantity ${back?.availability?.shipToLocationAvailability?.quantity}, expected 2`);
    step('withdrawn', await ebay.listing.withdrawOffer(ctx, offerId!));
  } finally {
    if (offerId) await ebay.listing.deleteOffer(ctx, offerId).catch((e) => console.error('  could not delete the offer:', e instanceof Error ? e.message : e));
  }
  console.log('\nSandbox smoke test passed. Compare the reply shapes above with the types marked // UNVERIFIED in apps/api/src/integrations/ebay.');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
