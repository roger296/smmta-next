import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { OrderErrorsTable } from './order-errors-panel';
import { CancelOnEbay, EbayOrderBlockView, ParcelList } from './order-card';
import { CourierMapEditor } from './courier-map';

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

describe('ParcelList', () => {
  const base = { courierName: 'Royal Mail', trackingNumber: 'AB123', lineCount: 1, error: null, sentAt: null };
  it('shows when tracking reached eBay, a parcel with no tracking, and Send again', () => {
    const onSend = vi.fn();
    render(
      <ParcelList
        onSend={onSend}
        parcels={[
          { ...base, key: 'wh', source: 'warehouse', shipped: true, status: 'succeeded', sentAt: '2026-12-07T10:00:00Z' },
          { ...base, key: 'so:1', source: 'supplier', shipped: true, status: 'no_tracking', trackingNumber: null, lineCount: 2 },
        ]}
      />,
    );
    expect(screen.getByTestId('parcel-wh')).toHaveTextContent(/On eBay since/);
    expect(screen.getByTestId('parcel-so:1')).toHaveTextContent('No tracking number, so not sent');
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
    expect(onSend).toHaveBeenCalled();
  });

  it('offers no Send again once every shipped parcel is on eBay', () => {
    render(<ParcelList onSend={vi.fn()} parcels={[{ ...base, key: 'wh', source: 'warehouse', shipped: true, status: 'succeeded' }]} />);
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
  });
});

describe('CourierMapEditor', () => {
  it('edits, adds and removes couriers and saves the map', () => {
    const onSave = vi.fn();
    render(<CourierMapEditor map={{ 'Royal Mail': 'RoyalMail', DPD: 'DPD' }} onSave={onSave} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1]!);
    fireEvent.click(screen.getByRole('button', { name: 'Add courier' }));
    fireEvent.change(screen.getByLabelText('Courier 2'), { target: { value: 'Yodel' } });
    fireEvent.change(screen.getByLabelText('eBay code 2'), { target: { value: 'Yodel' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save courier map' }));
    expect(onSave).toHaveBeenCalledWith({ 'Royal Mail': 'RoyalMail', Yodel: 'Yodel' });
  });
});

describe('CancelOnEbay', () => {
  it('warns about the seller rating and sends the chosen reason', () => {
    const onCancel = vi.fn();
    render(<CancelOnEbay onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel on eBay' }));
    expect(screen.getByText(/counts against your seller rating, which affects/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'OUT_OF_STOCK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the order on eBay' }));
    expect(onCancel).toHaveBeenCalledWith('OUT_OF_STOCK');
  });
});
