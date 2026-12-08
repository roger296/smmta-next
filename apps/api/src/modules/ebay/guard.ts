/**
 * The outbound guard (docs/ebay/SPEC.md § Switches; runbook D3). Every eBay
 * call that changes something, and every order read, asks here first.
 *
 *   kind          switch                         Pause
 *   listing       EBAY_LISTING_MODE (dry-run)    refused
 *   setup         EBAY_LISTING_MODE (dry-run)    refused   postage policies, locations
 *   stock         EBAY_STOCK_PUSH_ENABLED        refused
 *   fulfilment    EBAY_FULFILMENT_PUSH_ENABLED   refused
 *   cancellation  (none; approval rules apply)   refused
 *   notification  (none)                         refused   destination and subscriptions
 *   order-import  EBAY_ORDER_IMPORT_ENABLED      allowed   reads only: import carries on
 *
 * Returns 'live' or 'dry-run'; throws EbayOutboundRefusedError otherwise. In
 * dry-run the caller records what it would have sent (runLogged mode) and
 * makes no call.
 */
import { getEnv } from '../../config/env.js';
import type { EbayChannel } from './ebay-channels.js';

export type OutboundKind = 'listing' | 'setup' | 'stock' | 'fulfilment' | 'cancellation' | 'notification' | 'order-import';

export type GuardMode = 'live' | 'dry-run';

export class EbayOutboundRefusedError extends Error {
  constructor(
    public readonly kind: OutboundKind,
    public readonly reason: string,
  ) {
    super(`eBay ${kind} refused: ${reason}`);
    this.name = 'EbayOutboundRefusedError';
  }
}

export function outboundMode(kind: OutboundKind, channel: Pick<EbayChannel, 'paused'>): GuardMode {
  const env = getEnv();
  if (kind !== 'order-import' && channel.paused) {
    throw new EbayOutboundRefusedError(kind, 'the channel is paused');
  }
  switch (kind) {
    case 'listing':
    case 'setup':
      if (!env.EBAY_LISTING_MODE) throw new EbayOutboundRefusedError(kind, 'EBAY_LISTING_MODE is not set');
      return env.EBAY_LISTING_MODE === 'live' ? 'live' : 'dry-run';
    case 'stock':
      if (!env.EBAY_STOCK_PUSH_ENABLED) throw new EbayOutboundRefusedError(kind, 'EBAY_STOCK_PUSH_ENABLED is off');
      return 'live';
    case 'fulfilment':
      if (!env.EBAY_FULFILMENT_PUSH_ENABLED) throw new EbayOutboundRefusedError(kind, 'EBAY_FULFILMENT_PUSH_ENABLED is off');
      return 'live';
    case 'order-import':
      if (!env.EBAY_ORDER_IMPORT_ENABLED) throw new EbayOutboundRefusedError(kind, 'EBAY_ORDER_IMPORT_ENABLED is off');
      return 'live';
    case 'cancellation':
    case 'notification':
      return 'live';
  }
}

/** Throws unless the kind is allowed; returns the mode. Alias kept for the runbook's name. */
export const assertOutboundAllowed = outboundMode;

/** True when the kind would be allowed now (for status screens and skip-quietly paths). */
export function outboundAllowed(kind: OutboundKind, channel: Pick<EbayChannel, 'paused'>): boolean {
  try {
    outboundMode(kind, channel);
    return true;
  } catch (err) {
    if (err instanceof EbayOutboundRefusedError) return false;
    throw err;
  }
}

/** Each switch's state, for the Connection screen. */
export function switchStates(): Record<string, string | boolean> {
  const env = getEnv();
  return {
    EBAY_ENV: env.EBAY_ENV,
    EBAY_LISTING_MODE: env.EBAY_LISTING_MODE ?? '',
    EBAY_STOCK_PUSH_ENABLED: env.EBAY_STOCK_PUSH_ENABLED,
    EBAY_ORDER_IMPORT_ENABLED: env.EBAY_ORDER_IMPORT_ENABLED,
    EBAY_FULFILMENT_PUSH_ENABLED: env.EBAY_FULFILMENT_PUSH_ENABLED,
    EBAY_CANCEL_AUTO_APPROVE: env.EBAY_CANCEL_AUTO_APPROVE,
  };
}
