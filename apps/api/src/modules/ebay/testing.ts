/**
 * Test helpers for the eBay integration: a throwaway eBay channel, a connected
 * account on the fake OAuth server, and a fresh fake gateway. Never imported
 * by production code.
 */
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { resetEnvForTests } from '../../config/env.js';
import { channelAccounts, channels } from '../../db/schema/index.js';
import {
  FakeEbay,
  FakeEbayAuth,
  resetEbayForTests,
  resetRateLimitsForTests,
  setEbayAuthForTests,
  setEbayForTests,
} from '../../integrations/ebay/index.js';
import { resetCryptoForTests } from '../../shared/crypto/encrypt.js';
import { loadEbayChannel, type EbayChannel } from './ebay-channels.js';
import { getEbayTokens, resetEbayTokensForTests } from './token.service.js';

export interface EbayTestRig {
  fake: FakeEbay;
  auth: FakeEbayAuth;
  channelId: string;
  accountId: string;
  channel: () => Promise<EbayChannel>;
  cleanup: () => Promise<void>;
}

/** Fresh fakes wired into the factory. */
export function installFakes(): { fake: FakeEbay; auth: FakeEbayAuth } {
  // Token storage encrypts; tests supply their own key, as the supplier tests do.
  if (!process.env.ENCRYPTION_KEY && !process.env.JWT_SECRET) {
    process.env.ENCRYPTION_KEY = 'ebay-test-encryption-key-with-entropy';
    resetCryptoForTests();
  }
  resetEbayForTests();
  resetEbayTokensForTests();
  resetRateLimitsForTests();
  const auth = new FakeEbayAuth();
  const fake = new FakeEbay(getEbayTokens());
  setEbayAuthForTests(auth);
  setEbayForTests(fake);
  return { fake, auth };
}

/** An eBay channel (site profile, optional settings), not connected. */
export async function makeEbayChannel(opts: { settings?: Record<string, unknown>; paused?: boolean } = {}): Promise<string> {
  const db = getDb();
  const run = randomUUID().slice(0, 8);
  const [c] = await db
    .insert(channels)
    .values({
      slug: `ebay-test-${run}`,
      kind: 'MARKETPLACE',
      displayName: `eBay test ${run}`,
      config: { siteProfile: { marketplaceId: 'EBAY_GB' }, settings: opts.settings ?? {}, paused: opts.paused ?? false },
    })
    .returning({ id: channels.id });
  return c!.id;
}

/** A connected account for the channel, its tokens issued by the fake OAuth server. */
export async function connectAccount(channelId: string, auth: FakeEbayAuth): Promise<string> {
  const db = getDb();
  const [acc] = await db
    .insert(channelAccounts)
    .values({ provider: 'ebay', environment: 'sandbox', status: 'disconnected', displayName: 'Test seller' })
    .returning({ id: channelAccounts.id });
  const grant = await auth.exchangeCode(`code-${acc!.id}`);
  await getEbayTokens().storeGrant(acc!.id, grant);
  await db.update(channels).set({ accountId: acc!.id }).where(eq(channels.id, channelId));
  return acc!.id;
}

/** The whole rig: fakes, a channel and a connected account. */
export async function makeEbayRig(opts: { settings?: Record<string, unknown>; paused?: boolean } = {}): Promise<EbayTestRig> {
  const { fake, auth } = installFakes();
  const channelId = await makeEbayChannel(opts);
  const accountId = await connectAccount(channelId, auth);
  return {
    fake,
    auth,
    channelId,
    accountId,
    channel: () => loadEbayChannel(channelId),
    cleanup: async () => {
      const db = getDb();
      await db.delete(channels).where(eq(channels.id, channelId));
      await db.delete(channelAccounts).where(inArray(channelAccounts.id, [accountId]));
    },
  };
}

/** Set env switches for one test; returns a restore function. */
export function withEnv(vars: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvForTests();
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetEnvForTests();
  };
}
