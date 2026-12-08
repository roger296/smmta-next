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

import { ScopeEntryForm } from './scope-rules-panel';
import { ListingsTable, NotReadyList } from './listings-panel';
import { ProductPanelView } from './product-panel';

describe('ScopeEntryForm', () => {
  it('saving needs a preview first, and the preview shows what would change', () => {
    const onPreview = vi.fn();
    const onSave = vi.fn();
    const { rerender } = render(<ScopeEntryForm onPreview={onPreview} onSave={onSave} preview={null} />);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Id'), { target: { value: ' 3f0e7f4e-0000-4000-8000-000000000001 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(onPreview).toHaveBeenCalledWith({ level: 'category', refId: '3f0e7f4e-0000-4000-8000-000000000001', action: 'include', note: '' });
    rerender(<ScopeEntryForm onPreview={onPreview} onSave={onSave} preview={{ before: 0, after: 12, added: 12, removed: 0 }} />);
    expect(screen.getByRole('status')).toHaveTextContent('After this change: 12 (12 added, 0 removed)');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalled();
  });

  it('asks for the id or brand, and needs none for Everything', () => {
    const onPreview = vi.fn();
    render(<ScopeEntryForm onPreview={onPreview} onSave={() => {}} preview={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Paste the category');
    fireEvent.change(screen.getByLabelText('Level'), { target: { value: 'everything' } });
    expect(screen.queryByLabelText('Id')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(onPreview).toHaveBeenCalledWith(expect.objectContaining({ level: 'everything', refId: '' }));
  });
});

describe('ListingsTable', () => {
  it('shows status, quantity, price, the problem and the eBay link', () => {
    render(
      <ListingsTable
        rows={[
          { id: 'l1', kind: 'single', productId: 'p1', groupId: null, name: 'Hoodie', stockCode: 'H-1', status: 'active', statusLabel: 'Active', ebayListingId: '1100', ebayUrl: 'https://www.ebay.co.uk/itm/1100', lastError: null, lastPublishedAt: null, revisionsToday: 1, notReadyReasons: [], endReason: null, quantity: 7, price: '19.99', lastSync: '2026-12-07T10:00:00Z' },
          { id: 'l2', kind: 'single', productId: 'p2', groupId: null, name: 'Tee', stockCode: 'T-1', status: 'error', statusLabel: 'Error', ebayListingId: null, ebayUrl: null, lastError: 'Invalid category', lastPublishedAt: null, revisionsToday: 0, notReadyReasons: [], endReason: null, quantity: null, price: null, lastSync: null },
        ]}
      />,
    );
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByTestId('qty-l1')).toHaveTextContent('7 / —');
    expect(screen.getByText('£19.99')).toBeInTheDocument();
    expect(screen.getByText('Invalid category')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open on eBay' })).toHaveLength(1);
  });
});

describe('NotReadyList', () => {
  it('groups products by reason in plain words', () => {
    render(<NotReadyList groups={[{ check: 'image', count: 1, items: [{ productId: 'p1', name: 'Hoodie', stockCode: 'H', reason: 'image: no image at a public https address', live: false }] }]} />);
    expect(screen.getByText('Image (1)')).toBeInTheDocument();
    expect(screen.getByText(/no image at a public https address/)).toBeInTheDocument();
  });
});

describe('ProductPanelView', () => {
  it('saves the mode and cap; List now; End only when live', () => {
    const onSave = vi.fn();
    const onListNow = vi.fn();
    const onEnd = vi.fn();
    const { rerender } = render(<ProductPanelView data={{ listingMode: null, quantityCap: null, stockBuffer: null, listing: null }} onSave={onSave} onListNow={onListNow} onEnd={onEnd} />);
    expect(screen.getByText('Not on eBay')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End listing' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Listing mode'), { target: { value: 'always' } });
    fireEvent.change(screen.getByLabelText('Most shown on eBay'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ listingMode: 'always', quantityCap: 4 });
    fireEvent.click(screen.getByRole('button', { name: 'List now' }));
    expect(onListNow).toHaveBeenCalled();
    rerender(
      <ProductPanelView
        data={{ listingMode: 'always', quantityCap: 4, stockBuffer: null, listing: { id: 'l', status: 'active', statusLabel: 'Active', ebayListingId: '9', ebayUrl: 'https://x/9', notReadyReasons: [], lastError: null, endReason: null, quantity: 4, price: '9.99', sku: 'S' } }}
        onSave={onSave}
        onListNow={onListNow}
        onEnd={onEnd}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'End listing' }));
    expect(onEnd).toHaveBeenCalled();
  });
});

describe('Sync now', () => {
  it('is offered on live listings only', () => {
    const onSync = vi.fn();
    const base = { kind: 'single' as const, productId: 'p', groupId: null, name: 'N', stockCode: 'S', lastError: null, lastPublishedAt: null, revisionsToday: 0, notReadyReasons: [], endReason: null, quantity: 1, price: '1.00', lastSync: null, ebayUrl: null };
    render(
      <ListingsTable
        onSync={onSync}
        rows={[
          { ...base, id: 'live', status: 'active', statusLabel: 'Active', ebayListingId: '1' },
          { ...base, id: 'ended', status: 'ended', statusLabel: 'Ended', ebayListingId: '2' },
          { ...base, id: 'queued', status: 'queued', statusLabel: 'Queued', ebayListingId: null },
        ]}
      />,
    );
    const buttons = screen.getAllByRole('button', { name: 'Sync now' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(onSync).toHaveBeenCalledWith('live');
  });
});
