import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { GroupPanelView } from './group-panel';

describe('GroupPanelView', () => {
  it('shows each listing part and saves the group mode', () => {
    const onSave = vi.fn();
    render(
      <GroupPanelView
        onSave={onSave}
        data={{
          listingMode: 'auto',
          listings: [
            { id: 'a', part: null, status: 'active', statusLabel: 'Active', ebayListingId: '1', ebayUrl: 'https://x/1', variations: 250, quantity: 900, notReadyReasons: [], lastError: null },
            { id: 'b', part: 'p2', status: 'active', statusLabel: 'Active', ebayListingId: '2', ebayUrl: 'https://x/2', variations: 10, quantity: 40, notReadyReasons: [], lastError: null },
          ],
        }}
      />,
    );
    expect(screen.getByText(/250 variations, 900 available/)).toBeInTheDocument();
    expect(screen.getByText(/Part 2: 10 variations/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Listing mode for the group'), { target: { value: 'never' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith('never');
  });
});
