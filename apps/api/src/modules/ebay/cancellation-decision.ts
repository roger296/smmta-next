/**
 * The cancellation decision table (docs/ebay/SPEC.md § Cancellations, "What
 * happens, by order state"), as one pure function: an eBay cancellation
 * event and fresh facts about our order in, one action out.
 *
 *   event      facts                                        action
 *   requested  not picked, no label, no supplier order out  approve (hold if automatic approval is off)
 *   requested  supplier order already placed                hold: contact the supplier first
 *   requested  picked or labelled, not shipped              hold: no automatic decline
 *   requested  shipped                                      alert (a shipped order cannot be held)
 *   completed  any state before shipped, not invoiced       cancel locally
 *   completed  invoiced or shipped                          credit note, alert about the goods
 *   declined   held for the cancellation                    release the hold
 *
 * Everything else is "none", which is what makes a repeated event harmless:
 * an order already cancelled, a request already held for a person, a decline
 * with nothing held.
 */

export type CancelEventKind = 'requested' | 'completed' | 'declined';

export interface CancelFacts {
  cancelled: boolean;
  shipped: boolean;
  invoiced: boolean;
  picked: boolean;
  labelled: boolean;
  /** A supplier order that has gone (or may have gone) to the supplier. */
  supplierPlaced: boolean;
  /** Our cancellation hold is on the order. */
  heldForCancellation: boolean;
}

export type CancelAction =
  | { kind: 'approve' }
  | { kind: 'hold'; reason: string }
  | { kind: 'alert'; reason: string }
  | { kind: 'cancel' }
  | { kind: 'credit'; alsoCancel: boolean }
  | { kind: 'release' }
  | { kind: 'none'; reason: string };

export function decideCancellation(event: CancelEventKind, f: CancelFacts, opts: { autoApprove: boolean }): CancelAction {
  if (event === 'declined') {
    return f.heldForCancellation ? { kind: 'release' } : { kind: 'none', reason: 'nothing is held for this cancellation' };
  }
  if (f.cancelled) return { kind: 'none', reason: 'the order is already cancelled' };

  if (event === 'completed') {
    if (f.shipped || f.invoiced) return { kind: 'credit', alsoCancel: !f.shipped };
    return { kind: 'cancel' };
  }

  // requested
  if (f.shipped) return { kind: 'alert', reason: 'The buyer asked to cancel after the order was shipped. Answer the request on eBay.' };
  if (f.heldForCancellation) return { kind: 'none', reason: 'already held for a person to decide' };
  if (f.supplierPlaced) {
    return { kind: 'hold', reason: 'eBay buyer asked to cancel, but the supplier order has already been placed. Contact the supplier, then approve or decline on eBay.' };
  }
  if (f.picked || f.labelled) {
    return { kind: 'hold', reason: `eBay buyer asked to cancel, but the order is already ${f.labelled ? 'labelled' : 'picked'}. Approve or decline on eBay.` };
  }
  if (!opts.autoApprove) return { kind: 'hold', reason: 'eBay buyer asked to cancel. Automatic approval is off: approve or decline on eBay.' };
  return { kind: 'approve' };
}
