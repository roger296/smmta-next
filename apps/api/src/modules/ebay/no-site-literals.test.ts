/**
 * Decision D13 / SPEC § Other eBay sites, "Built now" item 2: no eBay site
 * literal (EBAY_GB, GBP, en-GB) or hard-coded VAT rate may appear in the
 * integration's code outside the site profile, so a second site is
 * configuration, not a code change. Fixtures and tests are exempt.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOTS = ['src/integrations/ebay', 'src/modules/ebay'];
const ALLOWED = new Set(['src/modules/ebay/site-profile.ts']);

const PATTERNS: Array<[string, RegExp]> = [
  ['EBAY_GB', /\bEBAY_GB\b/],
  ['GBP', /\bGBP\b/],
  ['en-GB', /\ben-GB\b/],
  ['a 20% VAT rate', /\bSTANDARD_VAT_20\b|\b20\s*%|\bvat\w*\s*[:=]\s*(?:20|0\.2|1\.2)\b/i],
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !/testing\.ts$/.test(name) ? [p] : [];
  });
}

export function findSiteLiterals(cwd: string): string[] {
  const hits: string[] = [];
  for (const root of ROOTS) {
    for (const file of files(join(cwd, root))) {
      const rel = relative(cwd, file);
      if (ALLOWED.has(rel)) continue;
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const [what, re] of PATTERNS) if (re.test(line)) hits.push(`${rel}:${i + 1} contains ${what}`);
        });
    }
  }
  return hits;
}

describe('no site literals outside the site profile', () => {
  it('finds none', () => {
    expect(findSiteLiterals(process.cwd())).toEqual([]);
  });

  it('would catch one', () => {
    const re = PATTERNS.map(([, r]) => r);
    expect(re.some((r) => r.test("const marketplaceId = 'EBAY_GB';"))).toBe(true);
    expect(re.some((r) => r.test("currency: 'GBP'"))).toBe(true);
    expect(re.some((r) => r.test("vatRate: 20,"))).toBe(true);
    expect(re.some((r) => r.test("const currency = profile.currency;"))).toBe(false);
  });
});
