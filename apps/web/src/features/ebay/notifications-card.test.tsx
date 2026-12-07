import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { NotificationList } from './notifications-card';

const row = (over: object) => ({ id: 'n1', notificationId: 'e1', topic: 'ORDER_CONFIRMATION', status: 'unhandled', attempts: 0, error: null, receivedAt: '2026-12-07T10:00:00Z', processedAt: null, ...over });

describe('NotificationList', () => {
  it('shows each event with its status in words and offers Replay only when not done', () => {
    const onReplay = vi.fn();
    render(<NotificationList rows={[row({}), row({ id: 'n2', status: 'processed', topic: 'AUTHORIZATION_REVOCATION' })]} onReplay={onReplay} />);
    expect(screen.getByText('Stored for later')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Replay' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(onReplay).toHaveBeenCalledWith('n1');
  });

  it('says when nothing has arrived', () => {
    render(<NotificationList rows={[]} onReplay={() => {}} />);
    expect(screen.getByText('No notifications received yet.')).toBeInTheDocument();
  });
});
