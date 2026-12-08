/**
 * The listing life cycle (docs/ebay/SPEC.md § Listing life cycle) as an
 * explicit state machine: only the transitions below are allowed.
 */

export const LISTING_STATES = ['not_eligible', 'not_ready', 'queued', 'active', 'out_of_stock', 'ended', 'error'] as const;
export type ListingState = (typeof LISTING_STATES)[number];

const ALLOWED: Record<ListingState, ListingState[]> = {
  not_eligible: ['not_ready', 'queued'],
  not_ready: ['not_eligible', 'queued'],
  queued: ['active', 'out_of_stock', 'ended', 'error', 'not_eligible', 'not_ready'],
  active: ['out_of_stock', 'queued', 'ended', 'error'],
  out_of_stock: ['active', 'queued', 'ended', 'error'],
  ended: ['queued', 'not_eligible', 'not_ready'],
  error: ['queued', 'ended', 'not_eligible', 'not_ready'],
};

export class ListingTransitionError extends Error {
  constructor(from: ListingState, to: ListingState) {
    super(`A listing cannot go from ${from} to ${to}`);
    this.name = 'ListingTransitionError';
  }
}

export function canTransition(from: ListingState, to: ListingState): boolean {
  return from === to || ALLOWED[from].includes(to);
}

export function assertTransition(from: ListingState, to: ListingState): ListingState {
  if (!canTransition(from, to)) throw new ListingTransitionError(from, to);
  return to;
}

/** Live on eBay (has an item number). */
export function isLive(s: ListingState): boolean {
  return s === 'active' || s === 'out_of_stock';
}

export const STATE_LABELS: Record<ListingState, string> = {
  not_eligible: 'Not eligible',
  not_ready: 'Not ready',
  queued: 'Queued',
  active: 'Active',
  out_of_stock: 'Out of stock',
  ended: 'Ended',
  error: 'Error',
};
