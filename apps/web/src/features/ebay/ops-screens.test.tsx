import { describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={to} {...(rest as object)}>
      {children}
    </a>
  ),
}));

import { ActivityFilters, ActivityTable, AlertList } from './activity-panel';
import { BulkBar, ListingsTable } from './listings-panel';
import { EbayDigestCard } from './digest-card';
import type { ListingRow } from './api';

const row = (over: Partial<ListingRow>): ListingRow => ({ id: 'l1', kind: 'single', productId: 'p1', groupId: null, name: 'Hoodie', stockCode: 'H-1', status: 'active', statusLabel: 'Active', ebayListingId: '1100', ebayUrl: null, lastError: null, lastPublishedAt: null, revisionsToday: 0, notReadyReasons: [], endReason: null, quantity: 7, ourQuantity: 7, price: '19.99', deliveryCost: '3.50', lastSync: null, ...over });

describe('Activity', () => {
  it('filters by result, operation, listing and order', () => {
    const onChange = vi.fn();
    render(<ActivityFilters value={{ page: 3 }} onChange={onChange} operations={['publishOffer', 'createShippingFulfillment']} />);
    fireEvent.change(screen.getByLabelText('Result'), { target: { value: 'problems' } });
    expect(onChange).toHaveBeenLastCalledWith({ page: 1, status: 'problems' });
    fireEvent.change(screen.getByLabelText('Operation'), { target: { value: 'createShippingFulfillment' } });
    expect(onChange).toHaveBeenLastCalledWith({ page: 1, operation: 'createShippingFulfillment' });
    fireEvent.change(screen.getByLabelText('Order id'), { target: { value: ' 5b8d0000-0000-4000-8000-000000000001 ' } });
    expect(onChange).toHaveBeenLastCalledWith({ page: 1, orderId: '5b8d0000-0000-4000-8000-000000000001' });
    fireEvent.change(screen.getByLabelText('Listing id'), { target: { value: 'abc' } });
    expect(onChange).toHaveBeenLastCalledWith({ page: 1, listingId: 'abc' });
  });

  it('shows each call with its result, and what was sent when a row is opened', () => {
    render(
      <ActivityTable
        rows={[{ id: 'a1', at: '2026-12-07T10:00:00Z', updatedAt: '2026-12-07T10:00:00Z', api: 'fulfillment', operation: 'createShippingFulfillment', entityType: 'order', entityId: 'o1', status: 'ambiguous', attempts: 2, httpStatus: null, error: 'timeout', request: { trackingNumber: 'AB1' }, response: null, completedAt: null }]}
      />,
    );
    expect(screen.getByText('Unknown outcome')).toBeInTheDocument();
    expect(screen.getByText('timeout')).toBeInTheDocument();
    fireEvent.click(screen.getByText('createShippingFulfillment'));
    expect(screen.getByText(/"trackingNumber": "AB1"/)).toBeInTheDocument();
  });

  it('lists alerts with their count and emailed state, and marks one dealt with', () => {
    const onResolve = vi.fn();
    render(
      <AlertList
        onResolve={onResolve}
        alerts={[{ id: 'x1', kind: 'ebay_cancellation_held', title: 'An eBay cancellation request is waiting for you', severity: 'urgent', message: 'Order 27-1 is on hold.', entityType: 'order', entityId: 'o1', count: 3, firstRaisedAt: '2026-12-07T08:00:00Z', lastRaisedAt: '2026-12-07T09:00:00Z', sentAt: '2026-12-07T08:05:00Z', resolvedAt: null }]}
      />,
    );
    expect(screen.getByText('×3')).toBeInTheDocument();
    expect(screen.getByTestId('alert-x1')).toHaveTextContent(/emailed/);
    fireEvent.click(screen.getByRole('button', { name: 'Mark dealt with' }));
    expect(onResolve).toHaveBeenCalledWith('x1');
  });
});

describe('Listings: our quantity and bulk actions', () => {
  it('shows our quantity beside eBay’s, marking a difference, and the delivery cost', () => {
    render(<ListingsTable rows={[row({}), row({ id: 'l2', quantity: 2, ourQuantity: 5 })]} />);
    expect(screen.getByTestId('qty-l1')).toHaveTextContent('7 / 7');
    expect(screen.getByTestId('qty-l2')).toHaveAttribute('title', 'Different: the next sync sends ours');
    expect(screen.getAllByText('£3.50')).toHaveLength(2);
  });

  it('ticks rows (or all) and runs a bulk action on them', () => {
    const Harness = () => {
      const [sel, setSel] = React.useState<Set<string>>(new Set());
      const [last, setLast] = React.useState('');
      return (
        <>
          <BulkBar count={sel.size} onAction={(a, m) => setLast(`${a}:${m ?? ''}:${[...sel].sort().join(',')}`)} />
          <ListingsTable rows={[row({}), row({ id: 'l2', name: 'Tee' })]} selected={sel} onSelect={setSel} />
          <output>{last}</output>
        </>
      );
    };
    render(<Harness />);
    expect(screen.queryByRole('toolbar')).toBeNull();
    fireEvent.click(screen.getByLabelText('Select Tee'));
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    expect(document.querySelector('output')!.textContent).toBe('sync::l2');
    fireEvent.click(screen.getByLabelText('Select all'));
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'never' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set mode' }));
    expect(document.querySelector('output')!.textContent).toBe('set-mode:never:l1,l2');
    fireEvent.click(screen.getByRole('button', { name: 'End (and set to Never)' }));
    expect(document.querySelector('output')!.textContent).toBe('end::l1,l2');
  });
});

describe('the digest’s eBay block', () => {
  const quiet = { connected: true, ordersImported: 0, listingsAdded: 0, listingsEnded: 0, callErrors: 0, orderErrors: 0, drift: [], waiting: [], heldCancellations: 0 };
  it('renders a quiet day', () => {
    render(<EbayDigestCard block={quiet} />);
    expect(screen.getByTestId('ebay-digest')).toHaveTextContent('No eBay orders or listing changes in the last 24 hours.');
    expect(screen.getByTestId('ebay-digest')).toHaveTextContent('Nothing waiting for you on eBay.');
  });

  it('renders a busy day with problems, drift and things waiting', () => {
    render(
      <EbayDigestCard
        block={{ ...quiet, ordersImported: 4, listingsAdded: 12, listingsEnded: 1, callErrors: 2, orderErrors: 1, drift: [{ channel: 'eBay UK', differences: 3, corrected: 3, at: '2026-12-07T03:30:00Z' }], waiting: [{ title: 'An eBay order is close to its dispatch-by time', count: 2 }], heldCancellations: 0 }}
      />,
    );
    const card = screen.getByTestId('ebay-digest');
    expect(card).toHaveTextContent('4 orders imported; 12 listings added, 1 ended.');
    expect(card).toHaveTextContent('2 failed calls, 1 order not imported.');
    expect(card).toHaveTextContent('Last night’s check (eBay UK): 3 differences, 3 corrected.');
    expect(card).toHaveTextContent('An eBay order is close to its dispatch-by time (2)');
    expect(screen.getByText('needs you')).toBeInTheDocument();
  });

  it('is left out by an older server', () => {
    const { container } = render(<EbayDigestCard block={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
