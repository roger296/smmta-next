import { describe, expect, it } from 'vitest';
import { fromRows, toRows } from './audience-builder';

describe('the audience builder’s rows', () => {
  it('reads a tree of simple rules and writes it back unchanged', () => {
    const tree = {
      all: [{ customer_of: 'filament-store' }, { last_order: { within_days: 90 } }, { on_list: ['Maki', 'Friends'] }],
      none: [{ customer_of: 'clothes-shop' }, { audience: 'Lapsed' }],
    };
    const rows = toRows(tree)!;
    expect(rows.include.map((r) => r.rule)).toEqual(['customer_of', 'ordered_within', 'on_list']);
    expect(fromRows(rows)).toEqual(tree);
  });

  it('reads the flat segment campaigns started with', () => {
    const rows = toRows({ status: 'all', interests_any: ['material:petg'], last_order_older_than_days: 90 })!;
    expect(fromRows(rows)).toEqual({ all: [{ status: 'all' }, { interested_in: 'material:petg' }, { last_order: { older_than_days: 90 } }] });
  });

  it('“any of” keeps its group, and empty rules are dropped', () => {
    expect(fromRows({ match: 'any', include: [{ rule: 'customer_of', values: ['a'] }, { rule: 'customer_of', values: [] }], exclude: [] })).toEqual({ any: [{ customer_of: 'a' }] });
    expect(fromRows({ match: 'all', include: [], exclude: [] })).toEqual({});
  });

  it('leaves to the JSON editor what the rows can’t show', () => {
    expect(toRows({ all: [{ any: [{ customer_of: 'a' }] }] })).toBeNull();
    expect(toRows({ bought: { material: 'pla' } })).toBeNull();
    expect(toRows({ contact_ids: ['x'] })).toBeNull();
    expect(toRows({ all: [], any: [] })).toBeNull();
  });
});
