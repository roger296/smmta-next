/**
 * The Connection screen in its four states: not connected, connected, paused
 * and expiring (plus withdrawn authorisation).
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ChannelConnectionCard, SwitchesCard, connectionState } from './connection-panel';
import type { EbayChannelStatus, EbayStatus } from './api';

const settings = {
  quantityCap: 10, warehouseBuffer: 0, dropshipBuffer: 2, maxSnapshotAgeHours: 12, outOfStockEndDays: 30,
  minMarginPercent: null, warehouseHandlingDays: 1, zeroRatedCategoryIds: [], paymentPolicyId: null,
  returnPolicyId: null, carrierMap: {}, revisionSoftLimit: 200, shippingServiceCode: '', cancelAutoApprove: true,
};

function channel(over: Partial<EbayChannelStatus> = {}): EbayChannelStatus {
  return { channelId: 'c1', slug: 'ebay-uk', name: 'eBay UK', marketplaceId: 'EBAY_GB', currency: 'GBP', paused: false, settings, account: null, ...over };
}

const account = {
  id: 'a1', environment: 'sandbox', displayName: 'Test seller', status: 'connected',
  connectedAt: '2026-12-01T10:00:00Z', refreshExpiresAt: '2028-06-01T10:00:00Z', expiringSoon: false, lastError: null,
};

function renderCard(ch: EbayChannelStatus) {
  const onConnect = vi.fn();
  const onPause = vi.fn();
  render(<ChannelConnectionCard channel={ch} environment="sandbox" onConnect={onConnect} onPause={onPause} />);
  return { onConnect, onPause };
}

describe('ChannelConnectionCard', () => {
  it('not connected: offers Connect to eBay and no Pause', () => {
    const { onConnect } = renderCard(channel());
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Connect to eBay' }));
    expect(onConnect).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Pause/ })).toBeNull();
  });

  it('connected: shows the account and expiry, and Pause everything', () => {
    const { onPause } = renderCard(channel({ account }));
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('Test seller')).toBeInTheDocument();
    expect(screen.getByText('1 June 2028')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Connect/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pause everything' }));
    expect(onPause).toHaveBeenCalledWith(true);
  });

  it('paused: says what stops and offers Resume', () => {
    const { onPause } = renderCard(channel({ account, paused: true }));
    expect(screen.getByText('Paused')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Orders are still imported');
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(onPause).toHaveBeenCalledWith(false);
  });

  it('expiring: warns and offers Reconnect', () => {
    renderCard(channel({ account: { ...account, expiringSoon: true, refreshExpiresAt: '2026-12-20T10:00:00Z' } }));
    expect(screen.getByText('Authorisation expiring soon')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('20 December 2026');
    expect(screen.getByRole('button', { name: 'Reconnect to eBay' })).toBeInTheDocument();
  });

  it('revoked: offers Reconnect, no Pause', () => {
    renderCard(channel({ account: { ...account, status: 'revoked', lastError: 'refused' } }));
    expect(screen.getByText('Authorisation withdrawn')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect to eBay' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Pause/ })).toBeNull();
  });

  it('state precedence', () => {
    expect(connectionState(channel())).toBe('not-connected');
    expect(connectionState(channel({ account, paused: true }))).toBe('paused');
  });
});

describe('SwitchesCard', () => {
  it('describes each switch in words', () => {
    const status: EbayStatus = {
      environment: 'sandbox', usingFake: true, channels: [],
      switches: { EBAY_ENV: 'sandbox', EBAY_LISTING_MODE: 'dry-run', EBAY_STOCK_PUSH_ENABLED: false },
      callsToday: { inventory: { calls: 3, failed: 1 } }, rateLimited: [],
    };
    render(<SwitchesCard status={status} />);
    expect(screen.getByText('Dry run (nothing sent)')).toBeInTheDocument();
    expect(screen.getByText('Stock and price updates')).toBeInTheDocument();
    expect(screen.getByText('inventory: 3 calls, 1 failed')).toBeInTheDocument();
    expect(screen.getByText(/Nothing reaches eBay/)).toBeInTheDocument();
  });
});
