import { describe, expect, it } from 'vitest';
import { decideCancellation, type CancelFacts } from './cancellation-decision.js';

const fresh: CancelFacts = { cancelled: false, shipped: false, invoiced: false, picked: false, labelled: false, supplierPlaced: false, heldForCancellation: false };
const on = { autoApprove: true };
const off = { autoApprove: false };

describe('the cancellation decision table, row by row', () => {
  it('1. requested, untouched: approve; with automatic approval off: hold', () => {
    expect(decideCancellation('requested', fresh, on)).toEqual({ kind: 'approve' });
    expect(decideCancellation('requested', fresh, off)).toMatchObject({ kind: 'hold', reason: expect.stringContaining('Automatic approval is off') });
  });

  it('2. requested, supplier order placed: hold (either setting)', () => {
    for (const o of [on, off]) expect(decideCancellation('requested', { ...fresh, supplierPlaced: true }, o)).toMatchObject({ kind: 'hold', reason: expect.stringContaining('supplier') });
  });

  it('3. requested, picked or labelled: hold; shipped: alert (no automatic decline)', () => {
    for (const o of [on, off]) {
      expect(decideCancellation('requested', { ...fresh, picked: true }, o)).toMatchObject({ kind: 'hold', reason: expect.stringContaining('picked') });
      expect(decideCancellation('requested', { ...fresh, labelled: true }, o)).toMatchObject({ kind: 'hold', reason: expect.stringContaining('labelled') });
      expect(decideCancellation('requested', { ...fresh, shipped: true, invoiced: true }, o)).toMatchObject({ kind: 'alert' });
    }
  });

  it('4. completed, before shipping: cancel locally, whatever was done to it', () => {
    expect(decideCancellation('completed', fresh, off)).toEqual({ kind: 'cancel' });
    expect(decideCancellation('completed', { ...fresh, picked: true, labelled: true, supplierPlaced: true, heldForCancellation: true }, on)).toEqual({ kind: 'cancel' });
  });

  it('5. completed, invoiced or shipped: credit note (and cancel too when not shipped)', () => {
    expect(decideCancellation('completed', { ...fresh, shipped: true, invoiced: true }, on)).toEqual({ kind: 'credit', alsoCancel: false });
    expect(decideCancellation('completed', { ...fresh, invoiced: true }, on)).toEqual({ kind: 'credit', alsoCancel: true });
  });

  it('6. declined or withdrawn: release a cancellation hold; nothing otherwise', () => {
    expect(decideCancellation('declined', { ...fresh, heldForCancellation: true }, on)).toEqual({ kind: 'release' });
    expect(decideCancellation('declined', fresh, on)).toMatchObject({ kind: 'none' });
  });

  it('repeats do nothing: already cancelled, or already held for a person', () => {
    expect(decideCancellation('completed', { ...fresh, cancelled: true }, on)).toMatchObject({ kind: 'none' });
    expect(decideCancellation('requested', { ...fresh, cancelled: true }, on)).toMatchObject({ kind: 'none' });
    expect(decideCancellation('requested', { ...fresh, heldForCancellation: true }, on)).toMatchObject({ kind: 'none' });
  });
});
