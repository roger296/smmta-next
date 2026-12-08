import { describe, expect, it } from 'vitest';
import { getEnv, resetEnvForTests } from '../../config/env.js';

describe('eBay switches', () => {
  it('ship off by default', () => {
    const keys = [
      'EBAY_ENV',
      'EBAY_LISTING_MODE',
      'EBAY_STOCK_PUSH_ENABLED',
      'EBAY_ORDER_IMPORT_ENABLED',
      'EBAY_FULFILMENT_PUSH_ENABLED',
      'EBAY_CANCEL_AUTO_APPROVE',
    ];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    keys.forEach((k) => delete process.env[k]);
    resetEnvForTests();
    try {
      const env = getEnv();
      expect(env.EBAY_ENV).toBe('sandbox');
      expect(env.EBAY_LISTING_MODE).toBeUndefined();
      expect(env.EBAY_STOCK_PUSH_ENABLED).toBe(false);
      expect(env.EBAY_ORDER_IMPORT_ENABLED).toBe(false);
      expect(env.EBAY_FULFILMENT_PUSH_ENABLED).toBe(false);
      expect(env.EBAY_CANCEL_AUTO_APPROVE).toBe(false);
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      resetEnvForTests();
    }
  });

  it('refuses an unknown value instead of guessing', () => {
    const saved = process.env.EBAY_STOCK_PUSH_ENABLED;
    const savedMode = process.env.EBAY_LISTING_MODE;
    try {
      process.env.EBAY_STOCK_PUSH_ENABLED = 'maybe';
      resetEnvForTests();
      expect(() => getEnv()).toThrow();
      delete process.env.EBAY_STOCK_PUSH_ENABLED;
      process.env.EBAY_LISTING_MODE = 'production';
      resetEnvForTests();
      expect(() => getEnv()).toThrow();
    } finally {
      if (saved === undefined) delete process.env.EBAY_STOCK_PUSH_ENABLED;
      else process.env.EBAY_STOCK_PUSH_ENABLED = saved;
      if (savedMode === undefined) delete process.env.EBAY_LISTING_MODE;
      else process.env.EBAY_LISTING_MODE = savedMode;
      resetEnvForTests();
    }
  });
});
