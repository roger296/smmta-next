import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { OrderErrorsTable } from './order-errors-panel';
import { EbayOrderBlockView } from './order-card';

describe('OrderErrorsTable', () => {
  it('shows each failed order with its reason, and Retry / Mark resolved', () => {
    const onRetry = vi.fn();
    const onResolve = vi.fn();
    render(<OrderErrorsTable onRetry={onRetry} onResolve={onResolve} rows={[{ id: 'e1', ebayOrderId: '21-1-2', reason: 'Unknown eBay SKU: X', attempts: 3, lastAttemptAt: '2026-12-07T10:00:00Z', resolvedAt: null, resolution: null }]} />);
    expect(screen.getByText('Unknown eBay SKU: X')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark resolved' }));
    expect(onRetry).toHaveBeenCalledWith('e1');
    expect(onResolve).toHaveBeenCalledWith('e1');
  });
});

describe('EbayOrderBlockView', () => {
  it('shows the eBay order number, buyer and dispatch-by, flagging a close deadline', () => {
    render(<EbayOrderBlockView now={new Date('2026-12-08T12:00:00Z')} data={{ ebayOrderId: '21-9-9', buyerUsername: 'maker_jo', shipBy: '2026-12-08T23:59:59Z', overseas: false, taxCollectedByEbay: false, cancelState: 'NONE_REQUESTED', fulfilmentPushedAt: null, lines: [] }} />);
    expect(screen.getByText('21-9-9')).toBeInTheDocument();
    expect(screen.getByText('maker_jo')).toBeInTheDocument();
    expect(screen.getByText('Due within a day')).toBeInTheDocument();
    expect(screen.getByText('Not yet')).toBeInTheDocument();
  });
});
