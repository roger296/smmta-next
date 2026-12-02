import { describe, expect, it } from 'vitest';
import { gbp, pct, rate, shortDay, showColour, ukDate } from './api';
import { funnelSteps } from './campaign-funnel';

describe('Store Analytics helpers', () => {
  it('UK dates, including across the clocks going back', () => {
    expect(ukDate(0, new Date('2026-12-02T23:30:00Z'))).toBe('2026-12-02');
    expect(ukDate(0, new Date('2026-07-02T23:30:00Z'))).toBe('2026-07-03'); // BST
    expect(ukDate(29, new Date('2026-12-31T12:00:00Z'))).toBe('2026-12-02');
  });

  it('money and rates', () => {
    expect(gbp(1234.5)).toBe('£1,234.50');
    expect(pct(0.0123, 2)).toBe('1.23%');
    expect(rate(1, 4)).toBe('25.0%');
    expect(rate(1, 0)).toBe('—');
  });

  it('day labels and colour names', () => {
    expect(shortDay('2026-11-26')).toBe('26 Nov');
    expect(showColour({ name: 'Classic Tee — Cream (L)', colour: 'Cream' })).toBe(false);
    expect(showColour({ name: 'AWDis College Hoodie', colour: 'Black' })).toBe(true);
    expect(showColour({ name: 'Hoodie', colour: null })).toBe(false);
  });

  it('the campaign funnel reads left to right', () => {
    const steps = funnelSteps({ sent: 100, delivered: 90, clicked: 9, visitors: 8, productViewers: 6, productViews: 10, basketVisitors: 2, addToCarts: 3, orders: 1, salesExVat: 20 });
    expect(steps.map((s) => [s.label, s.value, s.note])).toEqual([
      ['Delivered', 90, '90.0% of sent'],
      ['Clicked', 9, '10.0% of delivered'],
      ['Visited the shop', 8, 'daily visitors'],
      ['Viewed a product', 6, '75.0% of visitors'],
      ['Added to basket', 2, '25.0% of visitors'],
      ['Ordered', 1, '12.5% of visitors'],
    ]);
  });
});
