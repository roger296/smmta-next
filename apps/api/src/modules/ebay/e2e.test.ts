/**
 * Section 11, item 1: the whole integration end to end against the fake, on
 * the test database (the same flow as scripts/ebay/e2e-fake.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { runE2eFlow } from './e2e-flow.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

describe('eBay end to end against the fake', () => {
  it('connect → notifications → costs → category → scope → publish → sale → order → dispatch → cancellation → reconcile → nightly check → pause', async () => {
    const steps = await runE2eFlow(app);
    expect(steps.map((s) => s.step)).toEqual([
      'connect',
      'notifications',
      'delivery costs',
      'category',
      'scope',
      'publish',
      'storefront sale',
      'order by webhook',
      'dispatch',
      'cancellation',
      'reconcile',
      'nightly check',
      'pause',
    ]);
  }, 60_000);
});
